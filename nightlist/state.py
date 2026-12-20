"""Crash-safe JSON store.

``save`` writes the new content to ``<file>.tmp``, fsyncs it, copies the previous good file to
``<file>.bak`` and only then ``os.replace``s the temp file over the real one. A process killed at
any point leaves either the old or the new file whole. ``load`` ignores a half-written temp
file and, if the real file is missing or unreadable, falls back to ``<file>.bak``.

CLI::

    python -m nightlist.state get data/state/tasks.json [--key a.b]
    python -m nightlist.state set data/state/tasks.json a.b '{"x": 1}'
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any, Callable, Sequence

_MISSING = object()


class StateError(RuntimeError):
    """The store has data on disk but none of it can be read."""


def _read_json(path: Path) -> Any:
    """Parsed content of ``path``; raises FileNotFoundError, OSError or ValueError."""
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def _fsync_dir(directory: Path) -> None:
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:  # pragma: no cover - not supported on every platform
        return
    try:
        os.fsync(fd)
    except OSError:  # pragma: no cover
        pass
    finally:
        os.close(fd)


class JsonStore:
    def __init__(self, path: str | os.PathLike[str], default: Any = None):
        self.path = Path(path)
        self.default = default
        self.last_source = "none"  # "main", "backup" or "default" after a load

    @property
    def tmp_path(self) -> Path:
        return self.path.with_name(self.path.name + ".tmp")

    @property
    def backup_path(self) -> Path:
        return self.path.with_name(self.path.name + ".bak")

    def load(self) -> Any:
        """Return the stored value, the last good backup, or a copy of ``default``."""
        try:
            value = _read_json(self.path)
            self.last_source = "main"
            return value
        except FileNotFoundError:
            main_error: Exception | None = None
        except (OSError, ValueError) as exc:
            main_error = exc
        try:
            value = _read_json(self.backup_path)
            self.last_source = "backup"
            return value
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as exc:
            main_error = main_error or exc
        if main_error is not None:
            raise StateError(f"cannot read {self.path} or its backup: {main_error}") from main_error
        self.last_source = "default"
        return copy.deepcopy(self.default)

    def save(self, data: Any) -> None:
        """Atomically replace the stored value with ``data``."""
        payload = json.dumps(data, indent=2, sort_keys=True, ensure_ascii=False)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.tmp_path, "w", encoding="utf-8") as handle:
            handle.write(payload + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        self._refresh_backup()
        os.replace(self.tmp_path, self.path)
        _fsync_dir(self.path.parent)

    def _refresh_backup(self) -> None:
        """Keep a copy of the current file, but only if it is itself valid."""
        try:
            _read_json(self.path)
        except (OSError, ValueError):
            return
        staging = self.backup_path.with_name(self.backup_path.name + ".tmp")
        shutil.copyfile(self.path, staging)
        os.replace(staging, self.backup_path)

    def update(self, change: Callable[[Any], Any]) -> Any:
        """Load, apply ``change`` (it may mutate and return nothing), save and return the result."""
        current = self.load()
        result = change(current)
        if result is None:
            result = current
        self.save(result)
        return result


def _dig(data: Any, dotted: str) -> Any:
    for part in dotted.split("."):
        if isinstance(data, dict) and part in data:
            data = data[part]
        elif isinstance(data, list) and part.isdigit() and int(part) < len(data):
            data = data[int(part)]
        else:
            raise KeyError(dotted)
    return data


def _put(data: Any, dotted: str, value: Any) -> dict[str, Any]:
    root: dict[str, Any] = data if isinstance(data, dict) else {}
    node = root
    *parents, last = dotted.split(".")
    for part in parents:
        child = node.get(part)
        if not isinstance(child, dict):
            child = node[part] = {}
        node = child
    node[last] = value
    return root


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.state")
    sub = parser.add_subparsers(dest="command", required=True)
    get = sub.add_parser("get", help="print the stored value")
    get.add_argument("file")
    get.add_argument("--key", default=None, help="dotted path into the value")
    put = sub.add_parser("set", help="set a dotted key to a JSON value")
    put.add_argument("file")
    put.add_argument("key")
    put.add_argument("value", help="JSON, e.g. '{\"a\": 1}' or '\"text\"'")
    args = parser.parse_args(argv)

    store = JsonStore(args.file, default={})
    try:
        if args.command == "get":
            data = store.load()
            value = _dig(data, args.key) if args.key else data
            print(json.dumps({"ok": True, "source": store.last_source, "value": value}))
        else:
            value = json.loads(args.value)
            store.save(_put(store.load(), args.key, value))
            print(json.dumps({"ok": True, "key": args.key}))
    except KeyError as exc:
        print(json.dumps({"ok": False, "error": f"key not found: {exc.args[0]}"}))
        return 1
    except json.JSONDecodeError as exc:
        print(json.dumps({"ok": False, "error": f"value is not JSON: {exc}"}))
        return 2
    except StateError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 3
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
