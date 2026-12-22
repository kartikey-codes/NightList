"""Shared path-traversal guard (CWE-22 / pythonsecurity:S8707) for files reached from the
command line: ``forks.yaml``, ``repos.yaml`` and the ``.env`` file.

Mirrors the pattern :meth:`nightlist.github.GitHub._within_worktree` already uses: resolve the
path, compare it against an allowed base folder (resolved too, so an escaping symlink is caught),
and raise if it lands outside. The base defaults to the current working directory -- the project
folder the command runs in -- and can only be overridden by a Python keyword argument, never by a
command-line value.
"""

from __future__ import annotations

from pathlib import Path


class PathEscapesBase(ValueError):
    """``path`` resolves outside ``base``."""

    def __init__(self, path: str | Path, base: Path):
        self.path = path
        self.base = base
        super().__init__(f"{str(path)!r} resolves outside {base}")


def resolve_within(path: str | Path, base: str | Path | None = None) -> Path:
    """Resolve ``path`` (symlinks included) and refuse it if it escapes ``base``.

    ``base`` defaults to the current working directory. Raises :class:`PathEscapesBase` when
    the resolved path is neither equal to nor inside the resolved base.
    """
    base_path = Path(base).resolve() if base is not None else Path.cwd().resolve()
    target = Path(path).resolve()
    if target != base_path and base_path not in target.parents:
        raise PathEscapesBase(path, base_path)
    return target
