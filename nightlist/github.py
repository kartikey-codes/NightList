"""Git and GitHub work for the night crew, through the ``git`` and ``gh`` command lines.

Every step is idempotent, so a restart can repeat it safely:

* ``ensure_clone``  clone into ~/code/targets/<repo> if missing, fetch otherwise
* ``create_worktree``  ~/code/targets/.worktrees/<task id> on branch ``nightlist/<task id>`` from the
  default branch (an existing worktree or branch is reused)
* ``commit_all``  commit whatever the Builder changed (nothing to commit is not an error)
* ``push_branch``  push ``nightlist/<id>``; refuses any other branch, so the default branch is never pushed
* ``open_draft_pr``  open a DRAFT pull request, or return the one that already exists for the branch

GITHUB_TOKEN is handed to ``gh`` as GH_TOKEN and to git through ``gh auth git-credential``.
Commands run through an injectable ``runner`` so tests need neither git nor network.

CLI: ``python -m nightlist.github [--repos F] ensure-clone|worktree|commit|push|pr|publish ...``
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

from nightlist.repos import RegistryError, Repo, find_repo, load_repos

BRANCH_PREFIX = "nightlist/"
CREDENTIAL_HELPER = "credential.helper=!gh auth git-credential"


class GitHubError(RuntimeError):
    pass


@dataclass(frozen=True)
class CmdResult:
    code: int
    out: str = ""
    err: str = ""


Runner = Callable[[Sequence[str], "Path | None"], CmdResult]


def make_runner(token: str | None = None, timeout: int = 600) -> Runner:
    env = {**os.environ}
    if token:
        env["GH_TOKEN"] = token
        env["GITHUB_TOKEN"] = token
    env["GIT_TERMINAL_PROMPT"] = "0"

    def run(args: Sequence[str], cwd: Path | None = None) -> CmdResult:
        try:
            done = subprocess.run(
                list(args), cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, check=False
            )
        except FileNotFoundError as exc:
            raise GitHubError(f"{args[0]} is not installed") from exc
        except subprocess.TimeoutExpired as exc:
            raise GitHubError(f"{' '.join(args[:3])} timed out after {timeout}s") from exc
        return CmdResult(done.returncode, done.stdout.strip(), done.stderr.strip())

    return run


def branch_for(task_id: str) -> str:
    return BRANCH_PREFIX + task_id


class GitHub:
    def __init__(self, runner: Runner | None = None, targets_root: str | os.PathLike[str] | None = None):
        self.run = runner or make_runner(os.environ.get("GITHUB_TOKEN"))
        root = targets_root or os.environ.get("NIGHTLIST_TARGETS_ROOT") or "~/code/targets"
        self.targets_root = Path(root).expanduser()

    # -- helpers --------------------------------------------------------------------------------
    def _ok(self, args: Sequence[str], cwd: Path | None = None) -> str:
        result = self.run(args, cwd)
        if result.code != 0:
            raise GitHubError(f"{' '.join(args[:4])} failed ({result.code}): {result.err or result.out}")
        return result.out

    def _git(self, cwd: Path, *args: str) -> str:
        return self._ok(["git", *args], cwd)

    def _git_remote(self, cwd: Path, *args: str) -> str:
        return self._ok(["git", "-c", CREDENTIAL_HELPER, *args], cwd)

    def repo_path(self, repo: Repo) -> Path:
        return repo.local_path if repo.path else self.targets_root / repo.name

    def worktree_path(self, task_id: str) -> Path:
        return self.targets_root / ".worktrees" / task_id

    @staticmethod
    def _within_worktree(worktree: Path, path: str) -> Path:
        """Resolve ``path`` under ``worktree``, refusing anything that escapes it (CWE-22)."""
        base = worktree.resolve()
        target = (base / path).resolve()
        if target != base and base not in target.parents:
            raise GitHubError(f"refusing to touch {path!r}: outside the worktree")
        return target

    # -- steps ----------------------------------------------------------------------------------
    def ensure_clone(self, repo: Repo) -> Path:
        path = self.repo_path(repo)
        if (path / ".git").exists():
            self._git_remote(path, "fetch", "origin", "--prune")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            self._ok(["gh", "repo", "clone", repo.github, str(path)])
        return path

    def default_branch(self, repo: Repo, path: Path) -> str:
        result = self.run(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], path)
        if result.code == 0 and result.out.startswith("origin/"):
            return result.out[len("origin/") :]
        name = self._ok(["gh", "repo", "view", repo.github, "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"])
        if not name:
            raise GitHubError(f"cannot determine the default branch of {repo.github}")
        return name

    def create_worktree(self, repo: Repo, task_id: str) -> dict[str, str]:
        clone = self.ensure_clone(repo)
        base = self.default_branch(repo, clone)
        branch = branch_for(task_id)
        worktree = self.worktree_path(task_id)
        if (worktree / ".git").exists():
            return {"worktree": str(worktree), "branch": branch, "base": base, "reused": "true"}
        worktree.parent.mkdir(parents=True, exist_ok=True)
        self._git(clone, "worktree", "prune")
        exists = self.run(["git", "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"], clone).code == 0
        if exists:
            self._git(clone, "worktree", "add", str(worktree), branch)
        else:
            self._git(clone, "worktree", "add", "-b", branch, str(worktree), f"origin/{base}")
        return {"worktree": str(worktree), "branch": branch, "base": base, "reused": "false"}

    def changed_files(self, worktree: Path) -> list[str]:
        """Every tracked file git status reports as modified, staged, or untracked (not ignored)."""
        out = self._git(worktree, "status", "--porcelain")
        files: set[str] = set()
        for line in out.splitlines():
            if not line.strip():
                continue
            rest = line[3:] if len(line) > 3 else line.lstrip()
            if " -> " in rest:
                rest = rest.split(" -> ", 1)[1]
            rest = rest.strip().strip('"')
            if rest:
                files.add(rest)
        return sorted(files)

    def diff_stat(self, worktree: Path, base: str) -> dict[str, int]:
        out = self._git(worktree, "diff", "--numstat", f"origin/{base}")
        added = 0
        removed = 0
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 2:
                if parts[0] != "-": added += int(parts[0])
                if parts[1] != "-": removed += int(parts[1])
        return {"added": added, "removed": removed, "total": added + removed}

    def revert_file(self, worktree: Path, path: str) -> None:
        target = self._within_worktree(worktree, path)
        try:
            self._git(worktree, "checkout", "--", path)
        except GitHubError:
            try:
                target.unlink(missing_ok=True)
            except Exception:
                pass

    def commit_all(self, worktree: Path, message: str, base: str | None = None) -> dict[str, object]:
        """Commit every change in the worktree. ``ahead`` counts commits the branch has over ``origin/<base>``.

        Never stages ``node_modules`` at any depth. If ``node_modules`` is already covered by a
        ``.gitignore``, ``git add`` warns and exits non-zero ("ignored by one of your .gitignore
        files") even though the exclude pathspecs above already leave it out: that is a no-op, not
        a failure.
        """
        result = self.run(
            [
                "git", "add", "-A", "--", ".",
                ":(glob,exclude)node_modules", ":(glob,exclude)node_modules/**",
                ":(glob,exclude)**/node_modules", ":(glob,exclude)**/node_modules/**",
            ],
            worktree,
        )
        if result.code != 0 and "ignored by one of your .gitignore files" not in result.err:
            raise GitHubError(f"git add failed ({result.code}): {result.err or result.out}")
        dirty = self.run(["git", "diff", "--cached", "--quiet"], worktree).code != 0
        if dirty:
            self._git(worktree, "-c", "user.name=NightList", "-c", "user.email=nightlist@users.noreply.github.com",
                      "commit", "-m", message)
        sha = self._git(worktree, "rev-parse", "HEAD")
        if base is None:
            base = self._git(worktree, "rev-parse", "--abbrev-ref", "origin/HEAD").removeprefix("origin/")
        ahead = int(self._git(worktree, "rev-list", "--count", f"origin/{base}..HEAD") or 0)
        return {"committed": dirty, "sha": sha, "ahead": ahead}

    def push_branch(self, worktree: Path, branch: str) -> None:
        if not branch.startswith(BRANCH_PREFIX):
            raise GitHubError(f"refusing to push {branch!r}: the crew only pushes {BRANCH_PREFIX}* branches")
        self._git_remote(worktree, "push", "--set-upstream", "origin", f"{branch}:refs/heads/{branch}")

    def find_pr(self, repo: Repo, branch: str) -> dict[str, object] | None:
        out = self._ok(
            ["gh", "pr", "list", "--repo", repo.github, "--head", branch, "--state", "all",
             "--json", "number,url,isDraft,state", "--limit", "1"]
        )
        found = json.loads(out or "[]")
        return found[0] if found else None

    def open_draft_pr(self, repo: Repo, branch: str, base: str, title: str, body: str) -> dict[str, object]:
        existing = self.find_pr(repo, branch)
        if existing:
            return {"url": existing["url"], "number": existing["number"], "created": False}
        url = self._ok(
            ["gh", "pr", "create", "--draft", "--repo", repo.github, "--head", branch, "--base", base,
             "--title", title, "--body", body]
        ).splitlines()[-1]
        number = int(url.rstrip("/").rsplit("/", 1)[-1]) if url.rstrip("/").rsplit("/", 1)[-1].isdigit() else 0
        return {"url": url, "number": number, "created": True}

    def publish(self, repo: Repo, task_id: str, title: str, body: str) -> dict[str, object]:
        """Push the task branch and open (or reuse) its draft PR."""
        worktree = self.worktree_path(task_id)
        branch = branch_for(task_id)
        clone = self.repo_path(repo)
        base = self.default_branch(repo, clone)
        self.push_branch(worktree, branch)
        return {**self.open_draft_pr(repo, branch, base, title, body), "branch": branch, "base": base}

    def added_lines(self, worktree: Path, base: str) -> dict[str, list[list[int]]]:
        """Line ranges (1-based, inclusive) each committed file gained since it left ``origin/<base>``.

        A three-dot diff (against the merge base), renames off. Deleted files and symlinks are
        skipped; a changed binary file is listed with an empty range list.

        File names come from a NUL-separated ``--name-only -z`` listing, matched by position
        against each ``diff --git`` section: the header line itself is never parsed for a path,
        since a path containing a space, double quote, tab or backslash can make that line
        ambiguous or quoted.
        """
        names_out = self._git(
            worktree, "diff", "--no-renames", "-z", "--name-only", f"origin/{base}...HEAD",
        )
        names = [name for name in names_out.split("\0") if name]

        diff_out = self._git(
            worktree, "diff", "--no-renames", "--unified=0", f"origin/{base}...HEAD",
        )
        result: dict[str, list[list[int]]] = {}
        index = -1
        path: str | None = None
        deleted = False
        symlink = False
        last_header: str | None = None

        def finalize() -> None:
            if path is not None and not deleted and not symlink:
                result.setdefault(path, [])

        for line in diff_out.split("\n"):
            if line.startswith("diff --git "):
                # A file that changed between a regular file and a symlink gets two consecutive
                # sections with the identical header line; only a new header advances the name.
                if line == last_header:
                    continue
                last_header = line
                finalize()
                index += 1
                path = names[index] if index < len(names) else None
                deleted = False
                symlink = False
                continue
            if path is None:
                continue
            if line.startswith("deleted file mode"):
                deleted = True
            elif line.startswith("index ") and line.rstrip().endswith("120000"):
                symlink = True
            elif line.startswith("new file mode 120000") or line.startswith("old mode 120000") or line.startswith("new mode 120000"):
                symlink = True
            elif not deleted and not symlink:
                match = re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", line)
                if match:
                    start = int(match.group(1))
                    count = int(match.group(2)) if match.group(2) is not None else 1
                    entry = result.setdefault(path, [])
                    if count > 0:
                        entry.append([start, start + count - 1])
        finalize()
        return result

    def mark_ready(self, repo: Repo, pr_number: str | int) -> dict[str, object]:
        """Take a draft PR out of draft (the morning report's Approve button)."""
        self._ok(["gh", "pr", "ready", str(pr_number), "--repo", repo.github])
        return {"ready": str(pr_number)}


def _repo(args: argparse.Namespace) -> Repo:
    repo = find_repo(load_repos(args.repos), args.repo)
    if repo is None:
        raise GitHubError(f"unknown repo {args.repo!r}")
    return repo


def main(argv: Sequence[str] | None = None, github: GitHub | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.github")
    parser.add_argument("--repos", default="repos.yaml")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("ensure-clone", "worktree", "pr", "publish"):
        p = sub.add_parser(name)
        p.add_argument("--repo", required=True)
        if name != "ensure-clone":
            p.add_argument("--task", required=True)
        if name in ("pr", "publish"):
            p.add_argument("--title", required=True)
            p.add_argument("--body", default="")
    ready = sub.add_parser("ready")
    ready.add_argument("--repo", required=True)
    ready.add_argument("--pr", required=True)
    commit = sub.add_parser("commit")
    commit.add_argument("--worktree", required=True)
    commit.add_argument("--message", required=True)
    commit.add_argument("--base", default=None)
    push = sub.add_parser("push")
    push.add_argument("--worktree", required=True)
    push.add_argument("--branch", required=True)
    changed = sub.add_parser("changed-files")
    changed.add_argument("--worktree", required=True)
    diffstat = sub.add_parser("diff-stat")
    diffstat.add_argument("--worktree", required=True)
    diffstat.add_argument("--base", required=True)
    addedlines = sub.add_parser("added-lines")
    addedlines.add_argument("--worktree", required=True)
    addedlines.add_argument("--base", required=True)
    revert = sub.add_parser("revert-file")
    revert.add_argument("--worktree", required=True)
    revert.add_argument("--path", required=True)
    args = parser.parse_args(argv)

    gh = github or GitHub()
    try:
        if args.command == "ensure-clone":
            result: dict[str, object] = {"path": str(gh.ensure_clone(_repo(args)))}
        elif args.command == "worktree":
            result = dict(gh.create_worktree(_repo(args), args.task))
        elif args.command == "commit":
            result = gh.commit_all(Path(args.worktree), args.message, args.base)
        elif args.command == "push":
            gh.push_branch(Path(args.worktree), args.branch)
            result = {"pushed": args.branch}
        elif args.command == "changed-files":
            result = {"files": gh.changed_files(Path(args.worktree))}
        elif args.command == "diff-stat":
            result = gh.diff_stat(Path(args.worktree), args.base)
        elif args.command == "added-lines":
            result = {"files": gh.added_lines(Path(args.worktree), args.base)}
        elif args.command == "revert-file":
            gh.revert_file(Path(args.worktree), args.path)
            result = {"reverted": args.path}
        elif args.command == "pr":
            repo = _repo(args)
            base = gh.default_branch(repo, gh.repo_path(repo))
            result = gh.open_draft_pr(repo, branch_for(args.task), base, args.title, args.body)
        elif args.command == "ready":
            result = gh.mark_ready(_repo(args), args.pr)
        else:
            result = gh.publish(_repo(args), args.task, args.title, args.body)
    except (GitHubError, RegistryError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    print(json.dumps({"ok": True, **result}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
