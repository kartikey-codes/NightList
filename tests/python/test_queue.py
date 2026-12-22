import json
import threading

import pytest

from nightlist import queue
from nightlist.queue import QueueError, TaskQueue, step_index


def task(i, **kw):
    return {"id": i, "repo": "r", "title": f"t{i}", "details": "d", **kw}


def test_add_ignores_duplicates(tmp_path):
    q = TaskQueue(tmp_path / "s" / "tasks.json")
    assert q.add([task("a"), task("b")]) == {"added": ["a", "b"], "duplicates": []}
    assert q.add([task("b"), task("c")]) == {"added": ["c"], "duplicates": ["b"]}
    assert [t["id"] for t in q.list()] == ["a", "b", "c"]
    assert q.get("a")["status"] == "queued" and q.get("zzz") is None
    assert q.add([task("a")])["added"] == []


def test_add_validates(tmp_path):
    with pytest.raises(QueueError):
        TaskQueue(tmp_path / "t.json").add([{"id": "x", "repo": "r"}])


def test_message_survives_add_get_and_mark(tmp_path):
    q = TaskQueue(tmp_path / "t.json")
    q.add([task("a", source="sonar", rule="python:S1", file="x.py", line=1, message="fix this")])
    assert q.get("a")["message"] == "fix this"
    marked = q.mark("a", "running", "worktree")
    assert marked["message"] == "fix this"
    assert q.get("a")["message"] == "fix this"


def test_next_prefers_in_flight_then_queued_then_carried(tmp_path):
    q = TaskQueue(tmp_path / "t.json")
    assert q.next() is None
    q.add([task("a"), task("b"), task("c")])
    q.mark("a", "carried", reason="old")
    assert q.next()["id"] == "b"
    q.mark("c", "running", "worktree")
    assert q.next()["id"] == "c"
    for status in ("built", "pr_opened"):
        q.mark("c", status)
        assert q.next()["id"] == "c"
    q.mark("c", "done")
    q.mark("b", "failed", reason="x")
    assert q.next()["id"] == "a"
    q.mark("a", "done")
    assert q.next() is None


def test_mark_sets_checkpoint_fields_and_validates(tmp_path):
    q = TaskQueue(tmp_path / "t.json")
    q.add([task("a")])
    t = q.mark("a", "running", "worktree", add_attempt=True, branch="nightlist/a", worktree="/w", pr_url=None)
    assert (t["status"], t["step"], t["attempts"], t["branch"]) == ("running", "worktree", 1, "nightlist/a")
    assert "pr_url" not in t
    assert q.mark("a", reason="why")["status"] == "running"
    for bad in ({"status": "nope"}, {"step": "nope"}, {"bogus": 1}):
        with pytest.raises(QueueError):
            q.mark("a", **bad)
    with pytest.raises(QueueError):
        q.mark("missing", "done")
    assert [step_index(s) for s in (None, "worktree", "pr_opened")] == [-1, 0, 3]


def test_carry(tmp_path):
    q = TaskQueue(tmp_path / "t.json")
    q.add([task("a"), task("b"), task("c")])
    q.mark("a", "done")
    assert q.carry("out of time") == ["b", "c"]
    assert q.get("b")["status"] == "carried" and q.get("b")["reason"] == "out of time"
    assert q.carry("again") == ["b", "c"]
    assert q.get("a")["status"] == "done"


def test_survives_half_written_temp_file(tmp_path):
    q = TaskQueue(tmp_path / "t.json")
    q.add([task("a")])
    q.store.tmp_path.write_text('{"tasks": [{"id": "zz')
    assert [t["id"] for t in q.list()] == ["a"]
    q.add([task("b")])
    assert [t["id"] for t in q.list()] == ["a", "b"]


def test_concurrent_adds_do_not_lose_tasks(tmp_path):
    path = tmp_path / "t.json"
    threads = [threading.Thread(target=lambda n=n: TaskQueue(path).add([task(f"t{n}")])) for n in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(TaskQueue(path).list()) == 12


def test_default_file_uses_data_dir(monkeypatch, tmp_path):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    assert queue.default_file() == tmp_path / "state" / "tasks.json"
    assert TaskQueue().path == tmp_path / "state" / "tasks.json"


def run_cli(capsys, tmp_path, *argv, stdin=None, monkeypatch=None):
    if stdin is not None:
        import io
        monkeypatch.setattr("sys.stdin", io.StringIO(stdin))
    code = queue.main(["--file", str(tmp_path / "t.json"), *argv])
    return code, json.loads(capsys.readouterr().out)


def test_cli(tmp_path, capsys, monkeypatch):
    code, out = run_cli(capsys, tmp_path, "add", stdin=json.dumps({"tasks": [task("a"), task("b")]}), monkeypatch=monkeypatch)
    assert code == 0 and out["added"] == ["a", "b"]
    assert run_cli(capsys, tmp_path, "add", "--json", json.dumps([task("c")]))[1]["added"] == ["c"]
    assert len(run_cli(capsys, tmp_path, "list")[1]["tasks"]) == 3
    assert run_cli(capsys, tmp_path, "list", "--status", "done")[1]["tasks"] == []
    assert run_cli(capsys, tmp_path, "next")[1]["task"]["id"] == "a"
    code, out = run_cli(capsys, tmp_path, "mark", "a", "--status", "running", "--step", "worktree",
                        "--add-attempt", "--branch", "nightlist/a")
    assert code == 0 and out["task"]["branch"] == "nightlist/a"
    assert run_cli(capsys, tmp_path, "get", "a")[1]["task"]["status"] == "running"
    assert run_cli(capsys, tmp_path, "carry", "--reason", "late")[1]["carried"] == ["b", "c"]
    for argv in (["get", "zzz"], ["mark", "a", "--status", "bad"]):
        code, out = run_cli(capsys, tmp_path, *argv)
        assert code == 1 and out["ok"] is False
    code, out = run_cli(capsys, tmp_path, "add", "--json", "{nope")
    assert code == 1 and "JSONDecodeError" in out["error"]
