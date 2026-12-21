import json
import re
from datetime import date, datetime, timezone

from nightlist import log
from nightlist.log import RunLogger, night_date


def at(hour, day=21):
    return datetime(2026, 12, day, hour, 0, 3, tzinfo=timezone.utc)


def test_log_line_and_event(tmp_path):
    logger = RunLogger(tmp_path / "runs", clock=lambda: at(22))
    event = logger.log("planner", "ordered   5\ntasks", task="ab12", n=5)
    line = (tmp_path / "runs" / "night-2026-12-21.log").read_text().strip()
    assert line == "2026-12-21T22:00:03Z [planner] task=ab12 ordered 5 tasks"
    assert event["n"] == 5
    assert json.loads((tmp_path / "runs" / "events.jsonl").read_text())["task"] == "ab12"


def test_no_task_and_night_rollover(tmp_path):
    clock = {"now": at(22)}
    logger = RunLogger(tmp_path, clock=lambda: clock["now"])
    logger.log("supervisor", "start")
    clock["now"] = at(7, day=22)
    logger.log("supervisor", "still going")
    logger.log("reporter", "explicit night", night=date(2026, 12, 20))
    files = sorted(p.name for p in tmp_path.glob("night-*.log"))
    assert files == ["night-2026-12-20.log", "night-2026-12-21.log"]
    lines = (tmp_path / "night-2026-12-21.log").read_text().splitlines()
    assert len(lines) == 2 and "task=- start" in lines[0]
    assert re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \[", lines[1])


def test_append_only_and_read_events_skips_torn_line(tmp_path):
    logger = RunLogger(tmp_path, clock=lambda: at(23))
    assert logger.read_events() == []
    logger.log("a", "one")
    logger.log("a", "two")
    with open(logger.events_path, "a") as fh:
        fh.write('{"ts": "torn')
    assert [e["message"] for e in logger.read_events()] == ["one", "two"]
    assert [e["message"] for e in logger.read_events(limit=1)] == ["two"]


def test_helpers():
    assert night_date(at(3, day=22)) == date(2026, 12, 21)
    assert log.format_timestamp(at(1)) == "2026-12-21T01:00:03Z"
    assert isinstance(log.utc_now(), datetime)


def test_default_clock_used(tmp_path):
    RunLogger(tmp_path).log("x", "now")
    assert len(list(tmp_path.glob("night-*.log"))) == 1


def test_cli(tmp_path, capsys):
    base = ["--runs-dir", str(tmp_path)]
    assert log.main([*base, "write", "hi", "--agent", "gate", "--task", "t1",
                     "--field", "n=3", "--field", "s=text"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["event"]["n"] == 3 and out["event"]["s"] == "text"
    assert log.main([*base, "write", "bad", "--field", "oops"]) == 2
    assert json.loads(capsys.readouterr().out)["ok"] is False
    assert log.main([*base, "tail", "-n", "5"]) == 0
    assert len(json.loads(capsys.readouterr().out)["events"]) == 1
    log.main([*base, "write", "second", "--agent", "gate"])
    capsys.readouterr()
    assert log.main([*base, "tail", "-n", "1", "--all"]) == 0
    assert len(json.loads(capsys.readouterr().out)["events"]) == 2
