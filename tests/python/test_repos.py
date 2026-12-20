import json

import pytest

from nightlist import repos
from nightlist.repos import RegistryError, find_repo, load_repos, parse_registry, suggest

YAML = """# comment
repos:
  - name: RAG_Chatbot
    github: kartikey-codes/RAG_Chatbot
    path: ~/code/targets/RAG_Chatbot
    sonar_project_key: "kartikey-codes_RAG_Chatbot"
  - name: bfhlcampus
    github: kartikey-codes/bfhlcampus   # trailing comment
    sonar_project_key: ''
"""


def test_parse_registry():
    found = parse_registry(YAML)
    assert [r.name for r in found] == ["RAG_Chatbot", "bfhlcampus"]
    assert found[0].sonar_project_key == "kartikey-codes_RAG_Chatbot"
    assert found[1].github == "kartikey-codes/bfhlcampus"
    assert found[1].sonar_project_key == "" and found[1].path == ""
    assert str(found[0].local_path).endswith("code/targets/RAG_Chatbot")
    assert not str(found[0].local_path).startswith("~")


def test_parse_registry_errors():
    with pytest.raises(RegistryError):
        parse_registry("repos:\n    name: x\n")
    with pytest.raises(RegistryError):
        parse_registry("repos:\n  - name\n")
    with pytest.raises(RegistryError):
        parse_registry("repos:\n  - name: only\n")
    assert parse_registry("other: 1\n") == []


def test_find_repo_variants():
    found = parse_registry(YAML)
    assert find_repo(found, "rag_chatbot").name == "RAG_Chatbot"
    assert find_repo(found, " BFHLCAMPUS ").name == "bfhlcampus"
    assert find_repo(found, "kartikey-codes/bfhlcampus").name == "bfhlcampus"
    assert find_repo(found, "rag chatbot").name == "RAG_Chatbot"
    assert find_repo(found, "nope") is None
    assert find_repo(found, "---") is None
    assert suggest(found, "RAG_Chatbo") == ["RAG_Chatbot"]


def test_real_registry_loads():
    assert len(load_repos("repos.yaml")) >= 1


def test_load_missing(tmp_path):
    with pytest.raises(RegistryError):
        load_repos(tmp_path / "missing.yaml")


def test_cli(tmp_path, capsys):
    f = tmp_path / "r.yaml"
    f.write_text(YAML)
    assert repos.main(["--file", str(f), "list"]) == 0
    assert len(json.loads(capsys.readouterr().out)["repos"]) == 2
    assert repos.main(["--file", str(f), "find", "rag_chatbot"]) == 0
    assert json.loads(capsys.readouterr().out)["repo"]["name"] == "RAG_Chatbot"
    assert repos.main(["--file", str(f), "find", "RAG_Chatbo"]) == 1
    assert json.loads(capsys.readouterr().out)["suggestions"] == ["RAG_Chatbot"]
    assert repos.main(["--file", str(tmp_path / "none.yaml"), "list"]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False
