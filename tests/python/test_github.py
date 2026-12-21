import json
from pathlib import Path

import pytest

from nightlist import github
from nightlist.github import CmdResult, GitHub, GitHubError, branch_for
from nightlist.repos import Repo

REPO = Repo(name="app", github="me/app", path="")


class Fake:
    """Scripted command runner: the first rule whose words all appear in the command wins."""

    def __init__(self, *rules):
        self.rules = list(rules)
        self.calls = []

    def __call__(self, args, cwd=None):
        self.calls.append(list(args))
        line = " ".join(args)
        for words, result in self.rules:
            if all(w in line for w in words.split("|")):
                return result(args) if callable(result) else result
        return CmdResult(0, "")

    def ran(self, *words):
        return [c for c in self.calls if all(w in " ".join(c) for w in words)]


def make(tmp_path, *rules):
    fake = Fake(*rules)
    return GitHub(fake, tmp_path), fake


def test_branch_for():
    assert branch_for("ab12") == "nightlist/ab12"


def test_ensure_clone_clones_then_fetches(tmp_path):
    gh, fake = make(tmp_path)
    path = gh.ensure_clone(REPO)
    assert path == tmp_path / "app" and fake.ran("gh repo clone me/app")
    (path / ".git").mkdir(parents=True)
    fake.calls.clear()
    gh.ensure_clone(REPO)
    assert fake.ran("fetch origin") and not fake.ran("clone")


def test_repo_path_prefers_registry_path(tmp_path):
    gh, _ = make(tmp_path)
    assert gh.repo_path(Repo("x", "me/x", str(tmp_path / "elsewhere"))) == tmp_path / "elsewhere"


def test_default_branch_from_git_or_gh(tmp_path):
    gh, _ = make(tmp_path, ("symbolic-ref", CmdResult(0, "origin/trunk")))
    assert gh.default_branch(REPO, tmp_path) == "trunk"
    gh, fake = make(tmp_path, ("symbolic-ref", CmdResult(1, "", "no")), ("repo view", CmdResult(0, "main")))
    assert gh.default_branch(REPO, tmp_path) == "main"
    gh, _ = make(tmp_path, ("symbolic-ref", CmdResult(1)), ("repo view", CmdResult(0, "")))
    with pytest.raises(GitHubError):
        gh.default_branch(REPO, tmp_path)


def test_create_worktree_new_branch_from_default(tmp_path):
    gh, fake = make(tmp_path, ("symbolic-ref", CmdResult(0, "origin/main")), ("rev-parse|--verify", CmdResult(1)))
    out = gh.create_worktree(REPO, "t1")
    assert out["worktree"] == str(tmp_path / ".worktrees" / "t1") and out["branch"] == "nightlist/t1"
    add = fake.ran("worktree add")[0]
    assert add[-4:] == ["-b", "nightlist/t1", str(tmp_path / ".worktrees" / "t1"), "origin/main"][-4:] or "origin/main" in add


def test_create_worktree_reuses_branch_and_existing_dir(tmp_path):
    gh, fake = make(tmp_path, ("symbolic-ref", CmdResult(0, "origin/main")), ("rev-parse|--verify", CmdResult(0, "abc")))
    gh.create_worktree(REPO, "t2")
    add = fake.ran("worktree add")[0]
    assert "-b" not in add and add[-1] == "nightlist/t2"
    (tmp_path / ".worktrees" / "t3").mkdir(parents=True)
    (tmp_path / ".worktrees" / "t3" / ".git").write_text("gitdir: x")
    fake.calls.clear()
    assert gh.create_worktree(REPO, "t3")["reused"] == "true"
    assert not fake.ran("worktree add")


def test_commit_all(tmp_path):
    gh, fake = make(
        tmp_path,
        ("diff|--cached", CmdResult(1)),
        ("rev-parse|HEAD", CmdResult(0, "sha1")),
        ("rev-list", CmdResult(0, "1")),
    )
    out = gh.commit_all(tmp_path, "msg", "main")
    assert out == {"committed": True, "sha": "sha1", "ahead": 1}
    assert fake.ran("commit", "-m", "msg")


def test_commit_all_nothing_to_commit_and_default_base(tmp_path):
    gh, fake = make(
        tmp_path,
        ("diff|--cached", CmdResult(0)),
        ("--abbrev-ref", CmdResult(0, "origin/main")),
        ("rev-parse|HEAD", CmdResult(0, "sha1")),
        ("rev-list", CmdResult(0, "0")),
    )
    out = gh.commit_all(tmp_path, "msg")
    assert out["committed"] is False and out["ahead"] == 0
    assert not fake.ran("commit")
    assert fake.ran("rev-list", "origin/main..HEAD")


def test_push_refuses_default_branch(tmp_path):
    gh, fake = make(tmp_path)
    for bad in ("main", "master", "feature/x"):
        with pytest.raises(GitHubError):
            gh.push_branch(tmp_path, bad)
    assert not fake.ran("push")
    gh.push_branch(tmp_path, "nightlist/x")
    assert fake.ran("push", "nightlist/x:refs/heads/nightlist/x", "credential.helper")


def test_open_draft_pr_creates_once_and_reuses(tmp_path):
    created = "https://github.com/me/app/pull/7"
    gh, fake = make(tmp_path, ("pr list", CmdResult(0, "[]")), ("pr create", CmdResult(0, f"Creating\n{created}")))
    out = gh.open_draft_pr(REPO, "nightlist/t", "main", "T", "B")
    assert out == {"url": created, "number": 7, "created": True}
    assert "--draft" in fake.ran("pr create")[0]
    existing = json.dumps([{"number": 7, "url": created, "isDraft": True, "state": "OPEN"}])
    gh, fake = make(tmp_path, ("pr list", CmdResult(0, existing)))
    assert gh.open_draft_pr(REPO, "nightlist/t", "main", "T", "B") == {"url": created, "number": 7, "created": False}
    assert not fake.ran("pr create")


def test_open_draft_pr_odd_url(tmp_path):
    gh, _ = make(tmp_path, ("pr list", CmdResult(0, "")), ("pr create", CmdResult(0, "https://x/y")))
    assert gh.open_draft_pr(REPO, "nightlist/t", "main", "T", "")["number"] == 0


def test_mark_ready(tmp_path):
    gh, fake = make(tmp_path, ("pr|ready", CmdResult(0, "")))
    assert gh.mark_ready(REPO, 7) == {"ready": "7"}
    assert fake.ran("pr", "ready", "7", "--repo", "me/app")


def test_mark_ready_failure_becomes_github_error(tmp_path):
    gh, _ = make(tmp_path, ("pr|ready", CmdResult(1, "", "not found")))
    with pytest.raises(GitHubError):
        gh.mark_ready(REPO, 7)


def test_failures_become_github_errors(tmp_path):
    gh, _ = make(tmp_path, ("pr list", CmdResult(4, "", "auth required")))
    with pytest.raises(GitHubError, match="auth required"):
        gh.find_pr(REPO, "nightlist/t")


def test_publish_pushes_then_opens_pr(tmp_path):
    gh, fake = make(
        tmp_path,
        ("symbolic-ref", CmdResult(0, "origin/main")),
        ("pr list", CmdResult(0, "[]")),
        ("pr create", CmdResult(0, "https://github.com/me/app/pull/9")),
    )
    out = gh.publish(REPO, "t9", "T", "B")
    assert out["number"] == 9 and out["branch"] == "nightlist/t9" and out["base"] == "main"
    order = [" ".join(c) for c in fake.calls]
    assert next(i for i, c in enumerate(order) if " push " in c) < next(i for i, c in enumerate(order) if "pr create" in c)


def test_merge_branch_calls_merges_api(tmp_path):
    gh, fake = make(
        tmp_path,
        ("symbolic-ref", CmdResult(0, "origin/main")),
        ("api|merges", CmdResult(0, json.dumps({"sha": "abc123"}))),
    )
    out = gh.merge_branch(REPO, "nightlist/sonar-setup", "nightlist: sonar setup")
    assert out == {"merged": True, "sha": "abc123", "base": "main"}
    call = fake.ran("api", "merges")[0]
    assert "base=main" in call and "head=nightlist/sonar-setup" in call


def test_merge_branch_refuses_non_nightlist_branch(tmp_path):
    gh, _ = make(tmp_path)
    with pytest.raises(GitHubError, match="refusing to merge"):
        gh.merge_branch(REPO, "main", "t")


def test_real_runner_runs_and_reports_errors(tmp_path):
    run = github.make_runner("tok")
    assert run(["python3", "-c", "print('hi')"], tmp_path) == CmdResult(0, "hi", "")
    assert run(["python3", "-c", "import sys; sys.exit(3)"], None).code == 3
    with pytest.raises(GitHubError, match="not installed"):
        run(["definitely-not-a-command-xyz"], None)
    with pytest.raises(GitHubError, match="timed out"):
        github.make_runner(None, timeout=1)(["python3", "-c", "import time; time.sleep(5)"], None)


def test_cli(tmp_path, capsys):
    reg = tmp_path / "repos.yaml"
    reg.write_text("repos:\n  - name: app\n    github: me/app\n")
    base = ["--repos", str(reg)]
    gh, fake = make(
        tmp_path,
        ("symbolic-ref", CmdResult(0, "origin/main")),
        ("rev-parse|--verify", CmdResult(1)),
        ("diff|--cached", CmdResult(1)),
        ("rev-parse|HEAD", CmdResult(0, "s")),
        ("rev-list", CmdResult(0, "2")),
        ("pr list", CmdResult(0, "[]")),
        ("pr create", CmdResult(0, "https://github.com/me/app/pull/3")),
        ("api|merges", CmdResult(0, json.dumps({"sha": "abc"}))),
    )
    cases = [
        (["ensure-clone", "--repo", "APP"], "path"),
        (["worktree", "--repo", "app", "--task", "t"], "branch"),
        (["commit", "--worktree", str(tmp_path), "--message", "m", "--base", "main"], "ahead"),
        (["push", "--worktree", str(tmp_path), "--branch", "nightlist/t"], "pushed"),
        (["pr", "--repo", "app", "--task", "t", "--title", "T"], "url"),
        (["publish", "--repo", "app", "--task", "t", "--title", "T", "--body", "B"], "number"),
        (["merge", "--repo", "app", "--branch", "nightlist/sonar-setup", "--title", "T"], "sha"),
    ]
    for argv, key in cases:
        assert github.main([*base, *argv], gh) == 0, argv
        assert key in json.loads(capsys.readouterr().out)
    assert github.main([*base, "worktree", "--repo", "zzz", "--task", "t"], gh) == 1
    assert "unknown repo" in json.loads(capsys.readouterr().out)["error"]
    assert github.main(["--repos", str(tmp_path / "no.yaml"), "ensure-clone", "--repo", "app"], gh) == 1
    assert github.main([*base, "push", "--worktree", str(tmp_path), "--branch", "main"], gh) == 1
    capsys.readouterr()
