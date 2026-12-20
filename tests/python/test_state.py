import json

import pytest

from nightlist import state
from nightlist.state import JsonStore, StateError


def test_default_when_missing_is_a_copy(tmp_path):
    store = JsonStore(tmp_path / "s.json", default={"tasks": []})
    value = store.load()
    assert value == {"tasks": []} and store.last_source == "default"
    value["tasks"].append(1)
    assert store.load() == {"tasks": []}


def test_save_load_roundtrip_and_no_tmp_left(tmp_path):
    store = JsonStore(tmp_path / "d" / "s.json")
    store.save({"a": 1})
    assert store.load() == {"a": 1} and store.last_source == "main"
    assert not store.tmp_path.exists()


def test_half_written_tmp_is_ignored(tmp_path):
    store = JsonStore(tmp_path / "s.json")
    store.save({"v": 1})
    store.tmp_path.write_text('{"v": 2, "tru')  # killed mid-write
    assert store.load() == {"v": 1}
    store.save({"v": 3})
    assert store.load() == {"v": 3}


def test_falls_back_to_backup_when_main_corrupt(tmp_path):
    store = JsonStore(tmp_path / "s.json")
    store.save({"v": 1})
    store.save({"v": 2})
    store.path.write_text("{broken")
    assert store.load() == {"v": 1} and store.last_source == "backup"


def test_backup_not_overwritten_by_corrupt_main(tmp_path):
    store = JsonStore(tmp_path / "s.json")
    store.save({"v": 1})
    store.save({"v": 2})
    store.path.write_text("{broken")
    store.save({"v": 3})
    assert json.loads(store.backup_path.read_text()) == {"v": 1}
    assert store.load() == {"v": 3}


def test_unreadable_everything_raises(tmp_path):
    store = JsonStore(tmp_path / "s.json")
    store.path.write_text("nope")
    with pytest.raises(StateError):
        store.load()
    store.backup_path.write_text("also nope")
    with pytest.raises(StateError):
        store.load()


def test_corrupt_main_with_no_backup_raises(tmp_path):
    store = JsonStore(tmp_path / "s.json")
    store.path.write_text("[")
    with pytest.raises(StateError):
        store.load()


def test_crash_before_replace_keeps_old_value(tmp_path, monkeypatch):
    store = JsonStore(tmp_path / "s.json")
    store.save({"v": 1})

    def boom(*_args):
        raise KeyboardInterrupt

    monkeypatch.setattr(state.os, "replace", boom)
    with pytest.raises(KeyboardInterrupt):
        store.save({"v": 2})
    monkeypatch.undo()
    assert store.load() == {"v": 1}


def test_update(tmp_path):
    store = JsonStore(tmp_path / "s.json", default={"n": 0})
    store.update(lambda d: d.update(n=d["n"] + 1))
    assert store.update(lambda d: {"n": d["n"] + 10}) == {"n": 11}
    assert store.load() == {"n": 11}


def test_cli_get_set(tmp_path, capsys):
    f = str(tmp_path / "s.json")
    assert state.main(["set", f, "a.b", '{"x": 1}']) == 0
    capsys.readouterr()
    assert state.main(["get", f]) == 0
    assert json.loads(capsys.readouterr().out)["value"] == {"a": {"b": {"x": 1}}}
    assert state.main(["get", f, "--key", "a.b.x"]) == 0
    assert json.loads(capsys.readouterr().out)["value"] == 1
    assert state.main(["get", f, "--key", "a.zzz"]) == 1
    assert "key not found" in json.loads(capsys.readouterr().out)["error"]
    assert state.main(["set", f, "k", "{not json"]) == 2
    capsys.readouterr()
    (tmp_path / "s.json").write_text("garbage")
    assert state.main(["get", f]) == 3
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_dig_list_index_and_put_over_non_dict():
    assert state._dig({"a": [{"b": 5}]}, "a.0.b") == 5
    with pytest.raises(KeyError):
        state._dig({"a": [1]}, "a.3")
    assert state._put([1], "x.y", 2) == {"x": {"y": 2}}
    assert state._put({"x": 1}, "x.y", 2) == {"x": {"y": 2}}
