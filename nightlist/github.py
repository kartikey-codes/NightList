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
        try:
            self._git(worktree, "checkout", "--", path)
        except GitHubError:
            try:
                (worktree / path).unlink(missing_ok=True)
            except Exception:
                pass

    def commit_all(self, worktree: Path, message: str, base: str | None = None) -> dict[str, object]:
        """Commit every change in the worktree. ``ahead`` counts commits the branch has over ``origin/<base>``."""
        self._git(worktree, "add", "-A")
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

    def mark_ready(self, repo: Repo, pr_number: str | int) -> dict[str, object]:
        """Take a draft PR out of draft (the morning report's Approve button)."""
        self._ok(["gh", "pr", "ready", str(pr_number), "--repo", repo.github])
        return {"ready": str(pr_number)}

    def merge_branch(self, repo: Repo, branch: str, title: str) -> dict[str, object]:
        """Merge ``branch`` straight into the default branch, no PR, via the GitHub merges API.

        For the fork lane's one-off sonar-setup commit only (see ``nightlist.forks``): the branch
        must already be pushed (:meth:`push_branch`). Never used on an upstream repo.
        """
        if not branch.startswith(BRANCH_PREFIX):
            raise GitHubError(f"refusing to merge {branch!r}: the crew only merges {BRANCH_PREFIX}* branches")
        clone = self.repo_path(repo)
        base = self.default_branch(repo, clone)
        out = self._ok(
            ["gh", "api", f"repos/{repo.github}/merges", "-f", f"base={base}", "-f", f"head={branch}",
             "-f", f"commit_message={title}"]
        )
        data = json.loads(out or "{}")
        return {"merged": True, "sha": data.get("sha", ""), "base": base}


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
    merge = sub.add_parser("merge", help="merge a pushed branch straight into the default branch (no PR)")
    merge.add_argument("--repo", required=True)
    merge.add_argument("--branch", required=True)
    merge.add_argument("--title", required=True)
    changed = sub.add_parser("changed-files")
    changed.add_argument("--worktree", required=True)
    diffstat = sub.add_parser("diff-stat")
    diffstat.add_argument("--worktree", required=True)
    diffstat.add_argument("--base", required=True)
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
        elif args.command == "merge":
            result = gh.merge_branch(_repo(args), args.branch, args.title)
        elif args.command == "changed-files":
            result = {"files": gh.changed_files(Path(args.worktree))}
        elif args.command == "diff-stat":
            result = gh.diff_stat(Path(args.worktree), args.base)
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
