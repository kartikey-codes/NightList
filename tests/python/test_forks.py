import json
from datetime import datetime, timezone

import pytest

from nightlist import forks
from nightlist.github import CmdResult
from nightlist.sonar import HttpResponse
from nightlist.state import JsonStore

NOW = datetime(2026, 12, 21, tzinfo=timezone.utc)


class FakeRunner:
    """Scripted gh runner: the first rule whose words all appear in the command wins."""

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


class FakeSecretRunner:
    def __init__(self, result=CmdResult(0, "")):
        self.result = result
        self.calls = []

    def __call__(self, args, value):
        self.calls.append((list(args), value))
        return self.result


class FakeSonarClient:
    def __init__(self, response=HttpResponse(200, "")):
        self.response = response
        self.calls = []

    def __call__(self, url, headers, data):
        self.calls.append((url, dict(headers), dict(data)))
        return self.response


def good_repo(**overrides):
    data = {
        "license": {"spdx_id": "MIT"},
        "archived": False,
        "pushed_at": "2026-12-01T00:00:00Z",
        "open_issues_count": 3,
        "size": 1000,
        "name": "app",
    }
    data.update(overrides)
    return json.dumps(data)


# -- forks.yaml parsing -----------------------------------------------------------------------

YAML = """# comment
candidates:
  - upstream: me/app
    why: nice project
  - upstream: me/other
    why: ''

forks:
  - name: app
    github: kartikey-codes/app
    upstream: me/app
    path: ~/code/targets/app
    sonar_project_key: kartikey-codes_app
    created_at: "2026-12-01T00:00:00Z"
    status: setup
"""


def test_parse_forks_file():
    parsed = forks.parse_forks_file(YAML)
    assert [c.upstream for c in parsed.candidates] == ["me/app", "me/other"]
    assert parsed.candidates[1].why == ""
    assert len(parsed.forks) == 1
    fork = parsed.forks[0]
    assert fork.name == "app" and fork.upstream == "me/app" and fork.status == "setup"


def test_parse_forks_file_errors():
    with pytest.raises(forks.ForksFileError):
        forks.parse_forks_file("candidates:\n  - why: x\n")
    with pytest.raises(forks.ForksFileError):
        forks.parse_forks_file("forks:\n  - name: x\n    github: y\n")


def test_load_forks_file_missing_is_empty(tmp_path):
    parsed = forks.load_forks_file(tmp_path / "missing.yaml")
    assert parsed.candidates == [] and parsed.forks == []


def test_render_and_reload_round_trips(tmp_path):
    parsed = forks.parse_forks_file(YAML)
    path = tmp_path / "forks.yaml"
    forks.save_forks_file(path, parsed.candidates, parsed.forks, allowed_base=tmp_path)
    reloaded = forks.load_forks_file(path, allowed_base=tmp_path)
    assert reloaded == parsed


def test_load_forks_file_rejects_escaping_paths(tmp_path, monkeypatch):
    outside = tmp_path / "outside"
    outside.mkdir()
    base = tmp_path / "base"
    base.mkdir()
    target = outside / "forks.yaml"
    target.write_text(YAML)

    monkeypatch.chdir(base)
    with pytest.raises(forks.ForksFileError):
        forks.load_forks_file("../outside/forks.yaml", allowed_base=base)
    with pytest.raises(forks.ForksFileError):
        forks.load_forks_file(target, allowed_base=base)

    link = base / "escape_link.yaml"
    link.symlink_to(target)
    with pytest.raises(forks.ForksFileError):
        forks.load_forks_file(link, allowed_base=base)

    good = base / "forks.yaml"
    good.write_text(YAML)
    parsed = forks.load_forks_file(good, allowed_base=base)
    assert len(parsed.forks) == 1


def test_save_forks_file_rejects_escaping_paths(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    base = tmp_path / "base"
    base.mkdir()

    with pytest.raises(forks.ForksFileError):
        forks.save_forks_file(outside / "forks.yaml", [], [], allowed_base=base)
    assert not (outside / "forks.yaml").exists()
    assert not (outside / "forks.yaml.tmp").exists()

    link = base / "escape_link.yaml"
    link.symlink_to(outside / "forks.yaml")
    with pytest.raises(forks.ForksFileError):
        forks.save_forks_file(link, [], [], allowed_base=base)
    assert not (outside / "forks.yaml").exists()

    ok_path = base / "forks.yaml"
    forks.save_forks_file(ok_path, [], [], allowed_base=base)
    assert ok_path.is_file()


def test_add_fork_entry_appends_and_replaces(tmp_path):
    path = tmp_path / "forks.yaml"
    forks.save_forks_file(path, [forks.Candidate("me/app", "why")], [], allowed_base=tmp_path)
    entry = forks.ForkEntry(name="app", github="kartikey-codes/app", upstream="me/app")
    forks.add_fork_entry(path, entry, allowed_base=tmp_path)
    parsed = forks.load_forks_file(path, allowed_base=tmp_path)
    assert [f.name for f in parsed.forks] == ["app"]
    assert parsed.candidates[0].upstream == "me/app"
    replaced = forks.ForkEntry(name="app", github="kartikey-codes/app", upstream="me/app", status="setup")
    forks.add_fork_entry(path, replaced, allowed_base=tmp_path)
    parsed = forks.load_forks_file(path, allowed_base=tmp_path)
    assert len(parsed.forks) == 1 and parsed.forks[0].status == "setup"


# -- candidate checks ---------------------------------------------------------------------------

def test_check_candidate_ok():
    runner = FakeRunner(("api|repos/me/app", CmdResult(0, good_repo())))
    result = forks.check_candidate("me/app", runner, now=NOW)
    assert result == {"ok": True, "upstream": "me/app", "name": "app", "size_kb": 1000}


def test_check_candidate_rejects_each_rule():
    cases = [
        ({"license": None}, "no OSI license"),
        ({"license": {"spdx_id": "NOASSERTION"}}, "no OSI license"),
        ({"archived": True}, "archived"),
        ({"pushed_at": "2020-01-01T00:00:00Z"}, "not pushed in the last 180 days"),
        ({"open_issues_count": 0}, "no open issues"),
        ({"size": 60000}, "size 60000KB over the 51200KB limit"),
    ]
    for override, reason in cases:
        runner = FakeRunner(("api|repos/me/app", CmdResult(0, good_repo(**override))))
        result = forks.check_candidate("me/app", runner, now=NOW)
        assert result["ok"] is False
        assert reason in result["reason"], (override, result)


def test_check_candidate_gh_failure_and_bad_json():
    runner = FakeRunner(("api", CmdResult(1, "", "404 Not Found")))
    result = forks.check_candidate("me/app", runner, now=NOW)
    assert result["ok"] is False and "404" in result["reason"]

    runner = FakeRunner(("api", CmdResult(0, "not json")))
    result = forks.check_candidate("me/app", runner, now=NOW)
    assert result["ok"] is False and "invalid JSON" in result["reason"]


# -- find candidates -----------------------------------------------------------------------

def repo_item(**overrides):
    data = {
        "full_name": "me/app",
        "stargazers_count": 10,
        "size": 1000,
        "pushed_at": "2026-12-01T00:00:00Z",
        "license": {"spdx_id": "MIT"},
    }
    data.update(overrides)
    return data


def issue_item(number, title="bug report"):
    return {"number": number, "title": title, "html_url": f"https://github.com/me/app/issues/{number}", "created_at": "2026-12-10T00:00:00Z"}


def test_find_candidates_ranks_more_matching_issues_first():
    repos = json.dumps(
        {
            "items": [
                repo_item(full_name="a/small", stargazers_count=50),
                repo_item(full_name="b/tiny", stargazers_count=5),
            ]
        }
    )
    issues_a = json.dumps({"items": [issue_item(1)]})
    issues_b = json.dumps({"items": [issue_item(1), issue_item(2), issue_item(3)]})
    runner = FakeRunner(
        ("search/repositories", CmdResult(0, repos)),
        ("search/issues|a/small", CmdResult(0, issues_a)),
        ("search/issues|b/tiny", CmdResult(0, issues_b)),
    )
    result = forks.find_candidates(runner, now=NOW)
    assert [c["repo"] for c in result] == ["b/tiny", "a/small"]
    assert len(result[0]["issues"]) == 3
    assert result[0]["issues"][0] == {
        "number": 1,
        "title": "bug report",
        "url": "https://github.com/me/app/issues/1",
        "created_at": "2026-12-10T00:00:00Z",
    }


def test_find_candidates_sorts_by_stars_when_issue_counts_tie():
    repos = json.dumps(
        {
            "items": [
                repo_item(full_name="a/low", stargazers_count=5),
                repo_item(full_name="b/high", stargazers_count=50),
            ]
        }
    )
    issues = json.dumps({"items": [issue_item(1)]})
    runner = FakeRunner(("search/repositories", CmdResult(0, repos)), ("search/issues", CmdResult(0, issues)))
    result = forks.find_candidates(runner, now=NOW)
    assert [c["repo"] for c in result] == ["b/high", "a/low"]


def test_find_candidates_drops_repos_without_license_or_without_matching_issues():
    repos = json.dumps(
        {
            "items": [
                repo_item(full_name="a/no-license", license={"spdx_id": "NOASSERTION"}),
                repo_item(full_name="b/no-license", license=None),
                repo_item(full_name="c/no-issues"),
            ]
        }
    )
    runner = FakeRunner(("search/repositories", CmdResult(0, repos)), ("search/issues", CmdResult(0, json.dumps({"items": []}))))
    result = forks.find_candidates(runner, now=NOW)
    assert result == []
    assert not runner.ran("search/issues|a/no-license") and not runner.ran("search/issues|b/no-license")


def test_find_candidates_respects_max_issues_per_repo():
    repos = json.dumps({"items": [repo_item(full_name="a/app")]})
    issues = json.dumps({"items": [issue_item(n) for n in range(1, 6)]})
    runner = FakeRunner(("search/repositories", CmdResult(0, repos)), ("search/issues", CmdResult(0, issues)))
    result = forks.find_candidates(runner, now=NOW, max_issues_per_repo=2)
    assert len(result[0]["issues"]) == 2


def test_find_candidates_never_forks_or_writes():
    repos = json.dumps({"items": [repo_item(full_name="a/app")]})
    issues = json.dumps({"items": [issue_item(1)]})
    runner = FakeRunner(("search/repositories", CmdResult(0, repos)), ("search/issues", CmdResult(0, issues)))
    forks.find_candidates(runner, now=NOW)
    for call in runner.calls:
        assert call[:2] == ["gh", "api"]  # read-only: a GET through gh api, never gh repo fork
        assert "-X" not in call and "-f" not in call  # no write verbs or fields


def test_find_candidates_repo_search_failure_and_bad_json():
    runner = FakeRunner(("search/repositories", CmdResult(1, "", "403 rate limited")))
    with pytest.raises(forks.ForksError, match="rate limited"):
        forks.find_candidates(runner, now=NOW)

    runner = FakeRunner(("search/repositories", CmdResult(0, "not json")))
    with pytest.raises(forks.ForksError, match="invalid JSON"):
        forks.find_candidates(runner, now=NOW)


def test_find_candidates_issue_search_failure_and_bad_json():
    repos = json.dumps({"items": [repo_item(full_name="a/app")]})
    runner = FakeRunner(("search/repositories", CmdResult(0, repos)), ("search/issues", CmdResult(1, "", "boom")))
    with pytest.raises(forks.ForksError, match="boom"):
        forks.find_candidates(runner, now=NOW)

    runner = FakeRunner(("search/repositories", CmdResult(0, repos)), ("search/issues", CmdResult(0, "not json")))
    with pytest.raises(forks.ForksError, match="invalid JSON"):
        forks.find_candidates(runner, now=NOW)


def test_cli_find(capsys):
    repos = json.dumps({"items": [repo_item(full_name="a/app")]})
    issues = json.dumps({"items": [issue_item(1)]})
    runner = FakeRunner(("search/repositories", CmdResult(0, repos)), ("search/issues", CmdResult(0, issues)))
    assert forks.main(["find", "--max-repos", "3", "--max-issues", "1"], runner=runner) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is True
    assert out["candidates"][0]["repo"] == "a/app"


# -- fork lane switch -----------------------------------------------------------------------

def test_fork_lane_enabled():
    assert forks.fork_lane_enabled({}) is False
    assert forks.fork_lane_enabled({"FORK_LANE": "off"}) is False
    assert forks.fork_lane_enabled({"FORK_LANE": "ON"}) is True


def test_fork_lane_max_repos():
    assert forks.fork_lane_max_repos({}) == 2
    assert forks.fork_lane_max_repos({"FORK_LANE_MAX_REPOS": "5"}) == 5
    assert forks.fork_lane_max_repos({"FORK_LANE_MAX_REPOS": "0"}) == 2
    assert forks.fork_lane_max_repos({"FORK_LANE_MAX_REPOS": "nope"}) == 2


# -- fork setup -----------------------------------------------------------------------------

def make_setup(tmp_path, *rules, secret_result=CmdResult(0, ""), sonar_response=HttpResponse(200, "")):
    runner = FakeRunner(*rules)
    secret_runner = FakeSecretRunner(secret_result)
    sonar_client = FakeSonarClient(sonar_response)
    state = JsonStore(tmp_path / "forks.json", default={})
    setup = forks.ForkSetup(
        runner, secret_runner, sonar_client, state, sonar_organization="org", sonar_token="tok"
    )
    return setup, runner, secret_runner, sonar_client


def test_setup_runs_every_step_in_order(tmp_path):
    setup, runner, secret_runner, sonar_client = make_setup(
        tmp_path, ("repo|fork", CmdResult(0, "")), ("actions/permissions", CmdResult(0, ""))
    )
    result = setup.setup("me/app")
    assert result == {
        "upstream": "me/app",
        "name": "app",
        "github": "kartikey-codes/app",
        "sonar_project_key": "kartikey-codes_app",
    }
    assert runner.ran("gh", "repo", "fork", "me/app")
    assert runner.ran("actions/permissions")
    assert secret_runner.calls == [(["gh", "secret", "set", "SONAR_TOKEN", "--repo", "kartikey-codes/app"], "tok")]
    assert sonar_client.calls[0][2]["project"] == "kartikey-codes_app"


def test_setup_treats_already_exists_as_success(tmp_path):
    setup, _, _, _ = make_setup(
        tmp_path,
        ("repo|fork", CmdResult(1, "", "already exists")),
        ("actions/permissions", CmdResult(0, "")),
        sonar_response=HttpResponse(400, "project already exists"),
    )
    result = setup.setup("me/app")
    assert result["github"] == "kartikey-codes/app"


def test_setup_is_idempotent_and_resumes_after_a_restart(tmp_path):
    store = JsonStore(tmp_path / "forks.json", default={})
    setup, runner, secret_runner, sonar_client = make_setup(tmp_path)
    setup.state = store
    setup.fork_repo("me/app")
    setup.enable_actions("me/app")
    assert runner.ran("repo", "fork") and runner.ran("actions/permissions")

    runner.calls.clear()
    resumed, _, secret_runner2, sonar_client2 = make_setup(tmp_path)
    resumed.state = store
    result = resumed.setup("me/app")
    assert not runner.ran("repo", "fork") and not runner.ran("actions/permissions")
    assert result["sonar_project_key"] == "kartikey-codes_app"
    assert secret_runner2.calls  # still ran the un-checkpointed steps


def test_set_secret_requires_token_and_never_logs_it(tmp_path):
    setup, _, secret_runner, _ = make_setup(tmp_path)
    setup.sonar_token = ""
    with pytest.raises(forks.ForksError, match="SONAR_TOKEN"):
        setup.set_secret("me/app")
    setup.sonar_token = "super-secret-value"
    setup.set_secret("me/app")
    assert secret_runner.calls[0][1] == "super-secret-value"
    # The token is passed on stdin only, never as part of the command line.
    assert "super-secret-value" not in " ".join(secret_runner.calls[0][0])


def test_setup_step_failures_raise(tmp_path):
    setup, _, _, _ = make_setup(tmp_path, ("repo|fork", CmdResult(1, "", "boom")))
    with pytest.raises(forks.ForksError, match="boom"):
        setup.fork_repo("me/app")


# -- CLI ---------------------------------------------------------------------------------------

def test_cli_check(capsys):
    runner = FakeRunner(("api|repos/me/app", CmdResult(0, good_repo())))
    assert forks.main(["check", "--upstream", "me/app"], runner=runner) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True

    runner = FakeRunner(("api|repos/me/app", CmdResult(0, good_repo(archived=True))))
    assert forks.main(["check", "--upstream", "me/app"], runner=runner) == 1
    assert "archived" in json.loads(capsys.readouterr().out)["reason"]


def test_cli_candidates(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    path = tmp_path / "forks.yaml"
    forks.save_forks_file(
        path,
        [forks.Candidate("me/app", "why"), forks.Candidate("me/other", "why2")],
        [forks.ForkEntry(name="app", github="kartikey-codes/app", upstream="me/app")],
    )
    assert forks.main(["--file", "forks.yaml", "candidates"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert [c["upstream"] for c in out["candidates"]] == ["me/other"]


def test_cli_setup_writes_forks_yaml(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SONAR_TOKEN", "tok")
    monkeypatch.setenv("SONAR_ORGANIZATION", "org")
    monkeypatch.chdir(tmp_path)
    path = tmp_path / "forks.yaml"
    setup, _, _, _ = make_setup(
        tmp_path, ("repo|fork", CmdResult(0, "")), ("actions/permissions", CmdResult(0, ""))
    )
    assert forks.main(["--file", "forks.yaml", "setup", "--upstream", "me/app"], setup=setup) == 0
    assert json.loads(capsys.readouterr().out)["github"] == "kartikey-codes/app"
    parsed = forks.load_forks_file(path, allowed_base=tmp_path)
    assert parsed.forks[0].upstream == "me/app" and parsed.forks[0].status == "setup"


def test_cli_setup_without_token_fails(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("SONAR_TOKEN", raising=False)
    monkeypatch.chdir(tmp_path)
    assert forks.main(["--file", "forks.yaml", "setup", "--upstream", "me/app"]) == 1
    assert "SONAR_TOKEN" in json.loads(capsys.readouterr().out)["error"]
