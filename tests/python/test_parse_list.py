import json

from nightlist import parse_list
from nightlist.parse_list import is_tonight_message, parse_message, task_id
from nightlist.repos import parse_registry

REPOS = parse_registry(
    "repos:\n  - name: RAG_Chatbot\n    github: u/RAG_Chatbot\n  - name: bfhlcampus\n    github: u/bfhlcampus\n"
)
MESSAGE = """tonight:
1. rag_chatbot: add a README with setup steps
2) bfhlcampus: fix the login redirect
   it loops when the cookie is missing
- nosuchrepo: do things
- RAG_Chatbo: typo repo
- just some words
- bfhlcampus:
"""


def test_parses_tasks_and_unclear():
    out = parse_message(MESSAGE, REPOS, "2026-12-21")
    assert [t["repo"] for t in out["tasks"]] == ["RAG_Chatbot", "bfhlcampus"]
    first, second = out["tasks"]
    assert first["title"] == "add a README with setup steps" and len(first["id"]) == 8
    assert second["details"] == "fix the login redirect\nit loops when the cookie is missing"
    assert second["title"] == "fix the login redirect"
    reasons = [u["reason"] for u in out["unclear"]]
    assert any("unknown repo 'nosuchrepo'" in r for r in reasons)
    assert any("did you mean RAG_Chatbot" in r for r in reasons)
    assert sum("expected '<repo>: <what to do>'" in r for r in reasons) == 2


def test_ids_are_stable_and_depend_on_day_repo_text():
    a = task_id("2026-12-21", "RAG_Chatbot", "Add  README")
    assert a == task_id("2026-12-21", "rag_chatbot", "add readme".replace("readme", "README"))
    assert a != task_id("2026-12-22", "RAG_Chatbot", "Add README")
    assert a != task_id("2026-12-21", "bfhlcampus", "Add README")


def test_duplicate_items_in_one_message_collapse():
    out = parse_message("tonight:\n1. bfhlcampus: x\n2. bfhlcampus: x\n", REPOS, "2026-12-21")
    assert len(out["tasks"]) == 1


def test_long_title_truncated_and_no_bullet_first_line():
    out = parse_message("tonight: bfhlcampus: " + "word " * 40, REPOS, "2026-12-21")
    assert len(out["tasks"][0]["title"]) <= 80 and out["tasks"][0]["title"].endswith("\u2026")


def test_default_day_is_today():
    assert parse_message("tonight:\n- bfhlcampus: x", REPOS)["tasks"][0]["id"]


def test_trigger():
    assert is_tonight_message("Tonight:\n1. x") and is_tonight_message("  tonight: x")
    assert not is_tonight_message("tonight I will sleep") and not is_tonight_message("/queue")


def test_cli(tmp_path, capsys, monkeypatch):
    monkeypatch.chdir(tmp_path)
    f = tmp_path / "r.yaml"
    f.write_text("repos:\n  - name: bfhlcampus\n    github: u/bfhlcampus\n")
    assert parse_list.main(["--repos", "r.yaml", "--date", "2026-12-21", "--text", "tonight:\n1. bfhlcampus: a"]) == 0
    assert json.loads(capsys.readouterr().out)["tasks"][0]["repo"] == "bfhlcampus"
    import io
    monkeypatch.setattr("sys.stdin", io.StringIO("tonight:\n1. zzz: a"))
    assert parse_list.main(["--repos", "r.yaml"]) == 0
    assert len(json.loads(capsys.readouterr().out)["unclear"]) == 1
    assert parse_list.main(["--repos", "nope.yaml", "--text", "x"]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False
