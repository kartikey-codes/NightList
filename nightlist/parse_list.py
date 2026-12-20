"""Turn a Telegram to-do message into tasks.

    tonight:
    1. RAG_Chatbot: add a README with setup steps
    2) bfhlcampus: fix the login redirect
       it loops when the cookie is missing      <- continuation line, joins item 2

Each item is ``<repo>: <what to do>``. Repos are matched case-insensitively against repos.yaml;
anything that cannot be matched comes back under ``unclear`` with a reason.

CLI: ``python -m nightlist.parse_list [--repos repos.yaml] [--date YYYY-MM-DD] [--text TEXT]``
(reads stdin without ``--text``) prints ``{"ok", "tasks", "unclear"}``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import date
from typing import Any, Sequence

from nightlist.repos import RegistryError, Repo, find_repo, load_repos, suggest

HEADER = re.compile(r"^\s*tonight\s*:?\s*", re.IGNORECASE)
TRIGGER = re.compile(r"^\s*tonight\s*:", re.IGNORECASE)
BULLET = re.compile(r"^\s*(?:\d+\s*[.)]|[-*\u2022])\s+(.*\S)\s*$")
TITLE_MAX = 80


def is_tonight_message(text: str) -> bool:
    return bool(TRIGGER.match(text))


def task_id(day: str, repo: str, text: str) -> str:
    """Short stable id: the same item sent on the same day always gets the same id."""
    normal = " ".join(text.lower().split())
    digest = hashlib.sha256(f"{day}|{repo.lower()}|{normal}".encode()).hexdigest()
    return digest[:8]


def _items(text: str) -> list[str]:
    body = HEADER.sub("", text.strip(), count=1)
    items: list[str] = []
    for line in body.splitlines():
        if not line.strip():
            continue
        match = BULLET.match(line)
        if match:
            items.append(match.group(1))
        elif items:
            items[-1] += "\n" + line.strip()
        else:
            items.append(line.strip())  # a first line without a bullet is still an item
    return items


def _title(text: str) -> str:
    first = text.splitlines()[0].strip()
    return first if len(first) <= TITLE_MAX else first[: TITLE_MAX - 1].rstrip() + "\u2026"


def parse_message(text: str, repos: Sequence[Repo], day: str | None = None) -> dict[str, Any]:
    day = day or date.today().isoformat()
    tasks: list[dict[str, str]] = []
    unclear: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in _items(text):
        name, sep, rest = item.partition(":")
        rest = rest.strip()
        if not sep or not rest:
            unclear.append({"text": item, "reason": "expected '<repo>: <what to do>'"})
            continue
        repo = find_repo(repos, name)
        if repo is None:
            hints = suggest(repos, name.strip())
            reason = f"unknown repo {name.strip()!r}" + (f" (did you mean {', '.join(hints)}?)" if hints else "")
            unclear.append({"text": item, "reason": reason})
            continue
        ident = task_id(day, repo.name, rest)
        if ident in seen:
            continue
        seen.add(ident)
        tasks.append({"id": ident, "repo": repo.name, "title": _title(rest), "details": rest})
    return {"tasks": tasks, "unclear": unclear}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.parse_list")
    parser.add_argument("--repos", default="repos.yaml")
    parser.add_argument("--date", default=None)
    parser.add_argument("--text", default=None, help="the message (default: read stdin)")
    args = parser.parse_args(argv)
    try:
        repos = load_repos(args.repos)
    except RegistryError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    text = args.text if args.text is not None else sys.stdin.read()
    print(json.dumps({"ok": True, **parse_message(text, repos, args.date)}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
