"""Append-only run log.

Every call writes one human-readable line to ``runs/night-<date>.log``::

    2026-12-21T22:00:03Z [planner] task=ab12cd34 ordered 5 tasks

and one JSON object to ``runs/events.jsonl``. Both files are only ever appended to and each
write is flushed and fsynced, so a killed process loses at most the line being written.

A night runs past midnight, so the ``<date>`` is the UTC date of the moment minus 12 hours:
22:00 on Dec 21 and 07:00 on Dec 22 both land in ``night-2026-12-21.log``.

CLI::

    python -m nightlist.log write --agent planner --task ab12 --field n=5 "ordered tasks"
    python -m nightlist.log tail [-n 20]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Sequence

NO_TASK = "-"
EVENTS_FILE = "events.jsonl"


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def format_timestamp(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def night_date(moment: datetime) -> date:
    """The night a moment belongs to (nights start in the evening and end the next morning)."""
    return (moment.astimezone(timezone.utc) - timedelta(hours=12)).date()


def _one_line(text: str) -> str:
    return " ".join(str(text).split())


def _append(path: Path, line: str) -> None:
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")
        handle.flush()
        os.fsync(handle.fileno())


class RunLogger:
    def __init__(self, runs_dir: str | os.PathLike[str] = "runs", clock: Callable[[], datetime] = utc_now):
        self.runs_dir = Path(runs_dir)
        self._clock = clock

    @property
    def events_path(self) -> Path:
        return self.runs_dir / EVENTS_FILE

    def log_path(self, night: date | None = None) -> Path:
        return self.runs_dir / f"night-{(night or night_date(self._clock())).isoformat()}.log"

    def log(
        self,
        agent: str,
        message: str,
        task: str | None = None,
        night: date | None = None,
        **fields: Any,
    ) -> dict[str, Any]:
        """Write one log line and one event. Returns the event that was written."""
        moment = self._clock()
        stamp = format_timestamp(moment)
        task_id = task or NO_TASK
        self.runs_dir.mkdir(parents=True, exist_ok=True)
        _append(self.log_path(night or night_date(moment)), f"{stamp} [{agent}] task={task_id} {_one_line(message)}")
        event: dict[str, Any] = {"ts": stamp, "agent": agent, "task": task, "message": message, **fields}
        _append(self.events_path, json.dumps(event, ensure_ascii=False, default=str))
        return event

    def read_events(self, limit: int | None = None) -> list[dict[str, Any]]:
        """Events in order. A torn last line (killed mid-write) is skipped."""
        if not self.events_path.is_file():
            return []
        events: list[dict[str, Any]] = []
        with open(self.events_path, encoding="utf-8") as handle:
            for line in handle:
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
        return events[-limit:] if limit else events


def _parse_fields(pairs: Sequence[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for pair in pairs:
        key, sep, raw = pair.partition("=")
        if not sep or not key:
            raise ValueError(f"--field expects KEY=VALUE, got {pair!r}")
        try:
            out[key] = json.loads(raw)
        except json.JSONDecodeError:
            out[key] = raw
    return out


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.log")
    parser.add_argument("--runs-dir", default=os.environ.get("RUNS_DIR", "runs"))
    sub = parser.add_subparsers(dest="command", required=True)
    write = sub.add_parser("write", help="append one log line and event")
    write.add_argument("message")
    write.add_argument("--agent", default="cli")
    write.add_argument("--task", default=None)
    write.add_argument("--field", action="append", default=[], metavar="KEY=VALUE")
    tail = sub.add_parser("tail", help="print the last events as JSON")
    tail.add_argument("-n", type=int, default=20)
    tail.add_argument("--all", action="store_true", help="every event ever written, not just the last -n")
    args = parser.parse_args(argv)

    logger = RunLogger(args.runs_dir)
    if args.command == "write":
        try:
            extra = _parse_fields(args.field)
        except ValueError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 2
        print(json.dumps({"ok": True, "event": logger.log(args.agent, args.message, args.task, **extra)}))
    else:
        print(json.dumps({"ok": True, "events": logger.read_events(None if args.all else max(args.n, 1))}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
