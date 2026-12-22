"""github.py against real git: a local bare repo plays GitHub's `origin`; only `gh` is faked."""

import subprocess

import pytest

from nightlist import github
from nightlist.github import CmdResult, GitHub, GitHubError
from nightlist.repos import Repo

GIT_ENV = [
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main",
    "-c", "protocol.file.allow=always",
]


def git(cwd, *args):
    subprocess.run(["git", *GIT_ENV, *args], cwd=cwd, check=True, capture_output=True, text=True)


@pytest.fixture
def world(tmp_path):
    """origin.git (bare) with one commit on main, and a GitHub object whose `gh` is a fake."""
    origin = tmp_path / "origin.git"
    seed = tmp_path / "seed"
    git(tmp_path, "init", "--bare", str(origin))
    git(tmp_path, "init", str(seed))
    (seed / "README.md").write_text("hello\n")
    git(seed, "add", "-A")
    git(seed, "commit", "-m", "init")
    git(seed, "branch", "-M", "main")
    git(seed, "remote", "add", "origin", str(origin))
    git(seed, "push", "origin", "main")
    git(tmp_path, "--git-dir", str(origin), "symbolic-ref", "HEAD", "refs/heads/main")

    targets = tmp_path / "targets"
    gh_calls = []
    real = github.make_runner(None)

    def runner(args, cwd=None):
        if args[0] == "gh":
            gh_calls.append(list(args))
            if args[1:3] == ["repo", "clone"]:
                subprocess.run(["git", *GIT_ENV, "clone", str(origin), args[4]], check=True, capture_output=True)
                return CmdResult(0)
            if args[1:3] == ["pr", "list"]:
                return CmdResult(0, "[]")
            if args[1:3] == ["pr", "create"]:
                return CmdResult(0, "https://github.com/me/app/pull/4")
            return CmdResult(1, "", "unexpected gh call")
        if args[0] == "git" and "commit" in args:
            args = [args[0], *GIT_ENV, *args[1:]]
        return real(args, cwd)

    repo = Repo(name="app", github="me/app", path=str(targets / "app"))
    return GitHub(runner, targets), repo, origin, gh_calls, targets


def test_clone_worktree_commit_push_and_pr_end_to_end(world):
    gh, repo, origin, gh_calls, targets = world

    info = gh.create_worktree(repo, "ab12cd34")
    worktree = targets / ".worktrees" / "ab12cd34"
    assert info == {"worktree": str(worktree), "branch": "nightlist/ab12cd34", "base": "main", "reused": "false"}
    assert (worktree / "README.md").read_text() == "hello\n"
    assert ["gh", "repo", "clone", "me/app", str(targets / "app")] in gh_calls

    # nothing changed yet: no commit, nothing ahead of main
    assert gh.commit_all(worktree, "nightlist(ab12cd34): nothing", "main")["ahead"] == 0

    (worktree / "NOTES.md").write_text("done by the crew\n")
    commit = gh.commit_all(worktree, "nightlist(ab12cd34): add notes", "main")
    assert commit["committed"] is True and commit["ahead"] == 1
    again = gh.commit_all(worktree, "nightlist(ab12cd34): add notes")  # base found from origin/HEAD
    assert again["committed"] is False and again["ahead"] == 1 and again["sha"] == commit["sha"]

    out = gh.publish(repo, "ab12cd34", "nightlist: add notes", "body")
    assert out["number"] == 4 and out["branch"] == "nightlist/ab12cd34" and out["created"] is True
    branches = subprocess.run(["git", "--git-dir", str(origin), "branch", "--list"], capture_output=True, text=True).stdout
    assert "nightlist/ab12cd34" in branches
    main_log = subprocess.run(["git", "--git-dir", str(origin), "log", "--oneline", "main"], capture_output=True, text=True).stdout
    assert main_log.count("\n") == 1  # main was never pushed to

    # a second run of every step is harmless
    assert gh.create_worktree(repo, "ab12cd34")["reused"] == "true"
    assert gh.publish(repo, "ab12cd34", "nightlist: add notes", "body")["number"] == 4
    assert len([c for c in gh_calls if c[1:3] == ["repo", "clone"]]) == 1  # cloned once, fetched after


def test_worktree_reuses_an_existing_branch_after_the_directory_is_lost(world):
    gh, repo, _origin, _calls, targets = world
    gh.create_worktree(repo, "t1")
    worktree = targets / ".worktrees" / "t1"
    (worktree / "x.txt").write_text("x")
    gh.commit_all(worktree, "nightlist(t1): x", "main")
    subprocess.run(["rm", "-rf", str(worktree)], check=True)  # a wiped disk, but the branch survives
    again = gh.create_worktree(repo, "t1")
    assert again["reused"] == "false" and (worktree / "x.txt").exists()


def test_the_default_branch_can_never_be_pushed(world):
    gh, repo, _origin, _calls, targets = world
    gh.create_worktree(repo, "t2")
    with pytest.raises(GitHubError, match="refusing to push"):
        gh.push_branch(targets / ".worktrees" / "t2", "main")


def test_added_lines_reports_ranges_since_base_and_skips_deletes_and_symlinks(world, tmp_path):
    gh, repo, origin, _calls, targets = world

    # seed origin/main with files that already existed before the task's branch diverged
    seed2 = tmp_path / "seed2"
    git(tmp_path, "clone", str(origin), str(seed2))
    (seed2 / "a [b].txt").write_text("one\ntwo\nthree\n")
    (seed2 / "to delete.txt").write_text("bye\n")
    git(seed2, "add", "-A")
    git(seed2, "commit", "-m", "seed extra files")
    git(seed2, "push", "origin", "main")

    gh.create_worktree(repo, "t3")
    worktree = targets / ".worktrees" / "t3"

    git(worktree, "rm", "to delete.txt")
    (worktree / "binary.bin").write_bytes(b"\x00\x01\x02binary")
    (worktree / "link.txt").symlink_to("a [b].txt")
    (worktree / "a [b].txt").write_text("one\ntwo\nthree\nfour\nfive\n")
    gh.commit_all(worktree, "nightlist(t3): more edits", "main")

    files = gh.added_lines(worktree, "main")
    assert files["a [b].txt"] == [[4, 5]]
    assert files["binary.bin"] == []
    assert "to delete.txt" not in files
    assert "link.txt" not in files


def test_added_lines_handles_spaced_folders_and_quoted_paths(world, tmp_path):
    gh, repo, origin, _calls, targets = world

    seed2 = tmp_path / "seed2"
    git(tmp_path, "clone", str(origin), str(seed2))
    (seed2 / "x b").mkdir()
    (seed2 / "x b" / "y.py").write_text("one\n")
    git(seed2, "add", "-A")
    git(seed2, "commit", "-m", "seed a spaced folder")
    git(seed2, "push", "origin", "main")

    gh.create_worktree(repo, "t5")
    worktree = targets / ".worktrees" / "t5"

    (worktree / "x b" / "y.py").write_text("one\ntwo\n")
    quoted_name = 'weird"name.py'
    (worktree / quoted_name).write_text("a\n")
    gh.commit_all(worktree, "nightlist(t5): spaced and quoted paths", "main")

    files = gh.added_lines(worktree, "main")
    assert files["x b/y.py"] == [[2, 2]]
    assert files[quoted_name] == [[1, 1]]


def test_added_lines_handles_a_regular_file_turned_symlink(world, tmp_path):
    gh, repo, origin, _calls, targets = world

    seed2 = tmp_path / "seed3"
    git(tmp_path, "clone", str(origin), str(seed2))
    (seed2 / "a.py").write_text("keep\n")
    (seed2 / "b.py").write_text("one\n")
    git(seed2, "add", "-A")
    git(seed2, "commit", "-m", "seed a.py and b.py")
    git(seed2, "push", "origin", "main")

    gh.create_worktree(repo, "t6")
    worktree = targets / ".worktrees" / "t6"

    (worktree / "a.py").unlink()
    (worktree / "a.py").symlink_to("b.py")
    (worktree / "b.py").write_text("one\ntwo\n")
    gh.commit_all(worktree, "nightlist(t6): a.py becomes a symlink", "main")

    files = gh.added_lines(worktree, "main")
    assert files["b.py"] == [[2, 2]]
    assert "a.py" not in files


def test_commit_all_never_stages_node_modules(world):
    gh, repo, _origin, _calls, targets = world
    gh.create_worktree(repo, "t4")
    worktree = targets / ".worktrees" / "t4"

    (worktree / "node_modules").mkdir()
    (worktree / "node_modules" / "pkg.js").write_text("junk\n")
    (worktree / "pkg" / "node_modules").mkdir(parents=True)
    (worktree / "pkg" / "node_modules" / "nested.js").write_text("junk\n")

    commit = gh.commit_all(worktree, "nightlist(t4): nothing but node_modules", "main")
    assert commit["committed"] is False and commit["ahead"] == 0
    status = subprocess.run(["git", "status", "--porcelain"], cwd=worktree, capture_output=True, text=True).stdout
    assert "node_modules" in status

    (worktree / "app.py").write_text("print('hi')\n")
    commit2 = gh.commit_all(worktree, "nightlist(t4): add app", "main")
    assert commit2["committed"] is True and commit2["ahead"] == 1
    tracked = subprocess.run(["git", "ls-tree", "-r", "--name-only", "HEAD"], cwd=worktree, capture_output=True, text=True).stdout
    assert "node_modules" not in tracked and "app.py" in tracked


def test_commit_all_tolerates_a_gitignored_node_modules(world):
    """When node_modules is already covered by a .gitignore, `git add` warns and exits non-zero
    even though the exclude pathspecs already leave it out. That must be a no-op, not a failure."""
    gh, repo, _origin, _calls, targets = world
    gh.create_worktree(repo, "t5")
    worktree = targets / ".worktrees" / "t5"

    (worktree / ".gitignore").write_text("node_modules/\n")
    (worktree / "node_modules").mkdir()
    (worktree / "node_modules" / "pkg.js").write_text("junk\n")
    (worktree / "app.py").write_text("print('hi')\n")

    commit = gh.commit_all(worktree, "nightlist(t5): add app with an ignored node_modules", "main")
    assert commit["committed"] is True and commit["ahead"] == 1
    tracked = subprocess.run(["git", "ls-tree", "-r", "--name-only", "HEAD"], cwd=worktree, capture_output=True, text=True).stdout
    assert "node_modules" not in tracked and "app.py" in tracked and ".gitignore" in tracked
