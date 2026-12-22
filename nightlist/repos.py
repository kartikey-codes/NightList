"""The repo registry (``repos.yaml``).

PyYAML is not a dependency, so this reads the one shape the file has: a ``repos:`` list of flat
``key: value`` entries. Values may be quoted; ``#`` starts a comment.

CLI: ``python -m nightlist.repos [--file repos.yaml] list`` or ``find NAME``.
"""

from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Sequence

from nightlist.pathguard import PathEscapesBase, resolve_within

DEFAULT_FILE = "repos.yaml"


class RegistryError(ValueError):
    """repos.yaml is missing or malformed."""


@dataclass(frozen=True)
class Repo:
    name: str
    github: str
    path: str = ""
    sonar_project_key: str = ""

    @property
    def local_path(self) -> Path:
        return Path(self.path).expanduser() if self.path else Path()

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    return value.split(" #", 1)[0].strip()


def parse_registry(text: str) -> list[Repo]:
    entries: list[dict[str, str]] = []
    in_repos = False
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.rstrip()
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if not raw[0].isspace() and stripped.startswith("repos:"):
            in_repos = True
            continue
        if not in_repos:
            continue
        if stripped.startswith("- "):
            entries.append({})
            stripped = stripped[2:].strip()
        if not entries:
            raise RegistryError(f"line {number}: expected '- name: ...'")
        key, sep, value = stripped.partition(":")
        if not sep or not key.strip():
            raise RegistryError(f"line {number}: expected 'key: value', got {stripped!r}")
        entries[-1][key.strip()] = _unquote(value)
    repos = []
    for entry in entries:
        if not entry.get("name") or not entry.get("github"):
            raise RegistryError(f"every repo needs name and github, got {entry}")
        repos.append(
            Repo(
                name=entry["name"],
                github=entry["github"],
                path=entry.get("path", ""),
                sonar_project_key=entry.get("sonar_project_key", ""),
            )
        )
    return repos


def load_repos(path: str | Path = DEFAULT_FILE, *, allowed_base: str | Path | None = None) -> list[Repo]:
    """``allowed_base`` (Python callers and tests only, never the command line) overrides the
    default base folder -- the current working directory -- that ``path`` must resolve inside.
    """
    file = Path(path)
    if not file.is_file():
        raise RegistryError(f"{file} not found (copy repos.example.yaml to repos.yaml)")
    try:
        resolved = resolve_within(file, allowed_base)
    except PathEscapesBase as exc:
        raise RegistryError(str(exc)) from exc
    return parse_registry(resolved.read_text(encoding="utf-8"))


def _squash(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def find_repo(repos: Sequence[Repo], name: str) -> Repo | None:
    """Match a name case-insensitively against the repo name or ``owner/name``; then ignoring punctuation."""
    wanted = name.strip().lower()
    for repo in repos:
        if wanted in (repo.name.lower(), repo.github.lower()):
            return repo
    squashed = _squash(wanted)
    if squashed:
        for repo in repos:
            if squashed == _squash(repo.name):
                return repo
    return None


def suggest(repos: Sequence[Repo], name: str) -> list[str]:
    return difflib.get_close_matches(name, [r.name for r in repos], n=3, cutoff=0.5)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.repos")
    parser.add_argument("--file", default=DEFAULT_FILE)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list")
    find = sub.add_parser("find")
    find.add_argument("name")
    args = parser.parse_args(argv)
    try:
        repos = load_repos(args.file)
    except RegistryError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    if args.command == "list":
        print(json.dumps({"ok": True, "repos": [r.to_dict() for r in repos]}))
        return 0
    repo = find_repo(repos, args.name)
    if repo is None:
        print(json.dumps({"ok": False, "error": f"unknown repo {args.name!r}", "suggestions": suggest(repos, args.name)}))
        return 1
    print(json.dumps({"ok": True, "repo": repo.to_dict()}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
