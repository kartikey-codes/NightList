"""The task queue: ``data/state/tasks.json``, written atomically through state.JsonStore.

A task carries a ``status`` (where it is in its life) and a ``step`` (the checkpoint: the last step
that finished). The night workflow checks ``step`` before doing anything, so a restart skips what is
done and never repeats a side effect such as opening a PR.

    status:  queued -> running -> built -> pr_opened -> done      (or failed / carried)
    step:    worktree -> tirion -> built -> pr_opened

Writers take an exclusive lock on ``tasks.json.lock``, so the Telegram bot adding tasks and the night
run marking them never overwrite each other.

CLI: ``python -m nightlist.queue [--file F] add|list|get|next|mark|carry|requeue`` (all print JSON).
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Sequence

from nightlist.state import JsonStore

STATUSES = ("queued", "running", "built", "pr_opened", "done", "failed", "carried")
IN_FLIGHT = ("running", "built", "pr_opened")
STEPS = ("worktree", "tirion", "built", "pr_opened", "gate_waiting", "gate_passed")
EXTRA_FIELDS = ("branch", "base", "worktree", "pr_url", "pr_number", "reason", "summary", "provider", "gate", "retried_night")


class QueueError(ValueError):
    pass


def default_file() -> Path:
    return Path(os.environ.get("DATA_DIR", "data")) / "state" / "tasks.json"


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def step_index(step: str | None) -> int:
    """Position of a checkpoint in the pipeline; -1 when nothing has finished."""
    return STEPS.index(step) if step else -1


class TaskQueue:
    def __init__(self, path: str | os.PathLike[str] | None = None):
        self.path = Path(path) if path else default_file()
        self.store = JsonStore(self.path, default={"tasks": []})

    @contextmanager
    def _locked(self) -> Iterator[None]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path.with_name(self.path.name + ".lock"), "a") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)

    def _tasks(self) -> list[dict[str, Any]]:
        return self.store.load()["tasks"]

    def list(self, status: str | None = None) -> list[dict[str, Any]]:
        tasks = self._tasks()
        return [t for t in tasks if status is None or t["status"] == status]

    def get(self, task_id: str) -> dict[str, Any] | None:
        return next((t for t in self._tasks() if t["id"] == task_id), None)

    def add(self, new_tasks: Sequence[dict[str, Any]]) -> dict[str, list[str]]:
        """Append tasks as ``queued``. A task whose id is already known is ignored."""
        added: list[str] = []
        duplicates: list[str] = []
        with self._locked():
            data = self.store.load()
            known = {t["id"] for t in data["tasks"]}
            for task in new_tasks:
                for key in ("id", "repo", "title"):
                    if not task.get(key):
                        raise QueueError(f"task needs {key}: {task}")
                if task["id"] in known:
                    duplicates.append(task["id"])
                    continue
                known.add(task["id"])
                new_task = {
                    "id": task["id"],
                    "repo": task["repo"],
                    "title": task["title"],
                    "details": task.get("details", ""),
                    "lane": task.get("lane") or "user",
                    "status": "queued",
                    "step": None,
                    "attempts": 0,
                    "added_at": _now(),
                    "updated_at": _now(),
                }
                for key in ("source", "rule", "file", "line", "message"):
                    if task.get(key) is not None:
                        new_task[key] = task[key]
                data["tasks"].append(new_task)
                added.append(task["id"])
            if added:
                self.store.save(data)
        return {"added": added, "duplicates": duplicates}

    def next(self) -> dict[str, Any] | None:
        """The task to work on: one a dead process left in flight, else queued, else carried."""
        tasks = self._tasks()
        for group in (IN_FLIGHT, ("queued",), ("carried",)):
            for task in tasks:
                if task["status"] in group:
                    return task
        return None

    def mark(
        self,
        task_id: str,
        status: str | None = None,
        step: str | None = None,
        add_attempt: bool = False,
        **fields: Any,
    ) -> dict[str, Any]:
        if status is not None and status not in STATUSES:
            raise QueueError(f"unknown status {status!r}; expected one of {', '.join(STATUSES)}")
        if step is not None and step not in STEPS:
            raise QueueError(f"unknown step {step!r}; expected one of {', '.join(STEPS)}")
        unknown = set(fields) - set(EXTRA_FIELDS)
        if unknown:
            raise QueueError(f"unknown field(s): {', '.join(sorted(unknown))}")
        with self._locked():
            data = self.store.load()
            task = next((t for t in data["tasks"] if t["id"] == task_id), None)
            if task is None:
                raise QueueError(f"no task {task_id!r}")
            if status is not None:
                task["status"] = status
            if step is not None:
                task["step"] = step
            if add_attempt:
                task["attempts"] = task.get("attempts", 0) + 1
            task.update({k: v for k, v in fields.items() if v is not None})
            task["updated_at"] = _now()
            self.store.save(data)
            return task

    def carry(self, reason: str) -> list[str]:
        """Mark every unfinished task ``carried`` with a reason (the night ran out)."""
        carried: list[str] = []
        with self._locked():
            data = self.store.load()
            for task in data["tasks"]:
                if task["status"] in ("queued", "carried"):
                    task["status"] = "carried"
                    task["reason"] = reason
                    task["updated_at"] = _now()
                    carried.append(task["id"])
            if carried:
                self.store.save(data)
        return carried

    def requeue(self, ids: Sequence[str] | None = None) -> dict[str, list[Any]]:
        """Put ``failed`` tasks back to ``queued`` (all of them when ``ids`` is None).

        The failure ``reason`` is cleared; the checkpoint ``step``, branch, worktree and attempts are
        kept, so the next run resumes where the task stopped (and its Tirion session, ``nl-<id>``,
        is resumed). Tasks that are not failed, or unknown, come back under ``skipped``.
        """
        requeued: list[dict[str, Any]] = []
        skipped: list[dict[str, Any]] = []
        with self._locked():
            data = self.store.load()
            by_id = {t["id"]: t for t in data["tasks"]}
            wanted = [t["id"] for t in data["tasks"] if t["status"] == "failed"] if ids is None else list(ids)
            for task_id in dict.fromkeys(wanted):
                task = by_id.get(task_id)
                if task is None:
                    skipped.append({"id": task_id, "status": None})
                elif task["status"] != "failed":
                    skipped.append({"id": task_id, "status": task["status"]})
                else:
                    task["status"] = "queued"
                    task.pop("reason", None)
                    task["updated_at"] = _now()
                    requeued.append(dict(task))
            if requeued:
                self.store.save(data)
        return {"requeued": requeued, "skipped": skipped}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.queue")
    parser.add_argument("--file", default=None, help="queue file (default: $DATA_DIR/state/tasks.json)")
    sub = parser.add_subparsers(dest="command", required=True)
    add = sub.add_parser("add", help="add tasks: JSON on stdin ({'tasks': [...]} or a list) or --json")
    add.add_argument("--json", default=None)
    listing = sub.add_parser("list")
    listing.add_argument("--status", default=None)
    get = sub.add_parser("get")
    get.add_argument("id")
    sub.add_parser("next")
    mark = sub.add_parser("mark")
    mark.add_argument("id")
    mark.add_argument("--status")
    mark.add_argument("--step")
    mark.add_argument("--add-attempt", action="store_true")
    for name in EXTRA_FIELDS:
        mark.add_argument("--" + name.replace("_", "-"), dest=name, default=None)
    carry = sub.add_parser("carry")
    carry.add_argument("--reason", required=True)
    requeue = sub.add_parser("requeue", help="put failed tasks back to queued (ids, or --all)")
    requeue.add_argument("ids", nargs="*")
    requeue.add_argument("--all", action="store_true")
    args = parser.parse_args(argv)

    queue = TaskQueue(args.file)
    try:
        if args.command == "add":
            payload = json.loads(args.json if args.json is not None else sys.stdin.read())
            tasks = payload["tasks"] if isinstance(payload, dict) else payload
            result: dict[str, Any] = queue.add(tasks)
        elif args.command == "list":
            result = {"tasks": queue.list(args.status)}
        elif args.command == "get":
            task = queue.get(args.id)
            if task is None:
                raise QueueError(f"no task {args.id!r}")
            result = {"task": task}
        elif args.command == "next":
            result = {"task": queue.next()}
        elif args.command == "mark":
            extras = {name: getattr(args, name) for name in EXTRA_FIELDS}
            result = {"task": queue.mark(args.id, args.status, args.step, args.add_attempt, **extras)}
        elif args.command == "requeue":
            if bool(args.ids) == bool(args.all):
                raise QueueError("requeue needs task ids or --all")
            result = dict(queue.requeue(None if args.all else args.ids))
        else:
            result = {"carried": queue.carry(args.reason)}
    except (QueueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))
        return 1
    print(json.dumps({"ok": True, **result}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
