import json

from nightlist import sonar
from nightlist.sonar import HttpResponse, Sonar, SonarError

PROJECT = "org_app"


class FakeClient:
    """Scripted HTTP client: the first rule whose path fragment is in the URL wins."""

    def __init__(self, *rules):
        self.rules = list(rules)
        self.calls = []

    def __call__(self, url, headers):
        self.calls.append((url, dict(headers)))
        for fragment, response in self.rules:
            if fragment in url:
                return response
        return HttpResponse(404, "")


def body(payload):
    return json.dumps(payload)


def test_gate_ok():
    client = FakeClient(
        (
            "qualitygates/project_status",
            HttpResponse(200, body({"projectStatus": {"status": "OK", "conditions": [{"metric": "coverage"}]}})),
        )
    )
    s = Sonar("token", "org", client)
    assert s.gate(PROJECT, 5) == {"status": "OK", "conditions": [{"metric": "coverage"}]}
    url, headers = client.calls[0]
    assert "projectKey=org_app" in url and "pullRequest=5" in url
    assert headers["Authorization"] == "Bearer token"


def test_gate_error():
    client = FakeClient(
        ("qualitygates/project_status", HttpResponse(200, body({"projectStatus": {"status": "ERROR", "conditions": []}})))
    )
    assert Sonar("token", client=client).gate(PROJECT, 5) == {"status": "ERROR", "conditions": []}


def test_gate_pending_when_no_analysis_yet():
    client = FakeClient(("qualitygates/project_status", HttpResponse(200, body({"projectStatus": {}}))))
    assert Sonar("token", client=client).gate(PROJECT, 5) == {"status": "PENDING", "conditions": []}


def test_gate_pending_on_404():
    client = FakeClient(("qualitygates/project_status", HttpResponse(404, "")))
    assert Sonar("token", client=client).gate(PROJECT, 5) == {"status": "PENDING", "conditions": []}


def test_gate_raises_on_other_errors():
    client = FakeClient(("qualitygates/project_status", HttpResponse(500, "")))
    try:
        Sonar("token", client=client).gate(PROJECT, 5)
        assert False, "expected SonarError"
    except SonarError:
        pass


def test_has_analysis_true_once_the_project_analysed():
    client = FakeClient(("project_analyses/search", HttpResponse(200, body({"analyses": [{"date": "2026-12-21"}]}))))
    assert Sonar("token", client=client).has_analysis(PROJECT) is True


def test_has_analysis_false_before_the_first_scan():
    client = FakeClient(("project_analyses/search", HttpResponse(200, body({"analyses": []}))))
    assert Sonar("token", client=client).has_analysis(PROJECT) is False


def test_has_analysis_false_on_error_status():
    client = FakeClient(("project_analyses/search", HttpResponse(404, "")))
    assert Sonar("token", client=client).has_analysis(PROJECT) is False


def test_pr_issues_combines_issues_and_hotspots():
    client = FakeClient(
        (
            "issues/search",
            HttpResponse(
                200,
                body(
                    {
                        "issues": [
                            {
                                "rule": "python:S100",
                                "severity": "MAJOR",
                                "component": f"{PROJECT}:nightlist/sonar.py",
                                "line": 42,
                                "message": "bad name",
                            }
                        ]
                    }
                ),
            ),
        ),
        (
            "hotspots/search",
            HttpResponse(
                200,
                body(
                    {
                        "hotspots": [
                            {
                                "ruleKey": "python:S8707",
                                "vulnerabilityProbability": "HIGH",
                                "component": f"{PROJECT}:nightlist/config.py",
                                "line": 10,
                                "message": "path traversal",
                            }
                        ]
                    }
                ),
            ),
        ),
    )
    issues = Sonar("token", client=client).pr_issues(PROJECT, 3)
    assert issues == [
        {"rule": "python:S100", "severity": "MAJOR", "file": "nightlist/sonar.py", "line": 42, "message": "bad name"},
        {
            "rule": "python:S8707",
            "severity": "HIGH",
            "file": "nightlist/config.py",
            "line": 10,
            "message": "path traversal",
        },
    ]


def test_backlog_sorts_most_severe_first_and_respects_limit():
    client = FakeClient(
        (
            "issues/search",
            HttpResponse(
                200,
                body(
                    {
                        "issues": [
                            {
                                "rule": "python:S1",
                                "severity": "MINOR",
                                "component": f"{PROJECT}:a.py",
                                "line": 1,
                                "message": "minor",
                            }
                        ]
                    }
                ),
            ),
        ),
        (
            "hotspots/search",
            HttpResponse(
                200,
                body(
                    {
                        "hotspots": [
                            {
                                "ruleKey": "python:S2",
                                "vulnerabilityProbability": "HIGH",
                                "component": f"{PROJECT}:b.py",
                                "line": 2,
                                "message": "high",
                            }
                        ]
                    }
                ),
            ),
        ),
    )
    backlog = Sonar("token", client=client).backlog(PROJECT, limit=1)
    assert backlog == [
        {"rule": "python:S2", "severity": "HIGH", "file": "b.py", "line": 2, "message": "high"}
    ]


def test_main_without_token_is_ok_false_and_exits_zero(monkeypatch, capsys):
    monkeypatch.delenv("SONAR_TOKEN", raising=False)
    code = sonar.main(["gate", "--project", PROJECT, "--pr", "1"])
    assert code == 0
    assert json.loads(capsys.readouterr().out) == {"ok": False, "error": "SONAR_TOKEN is not set"}


def test_main_gate_prints_json(monkeypatch, capsys):
    monkeypatch.setenv("SONAR_TOKEN", "t")
    monkeypatch.setenv("SONAR_ORGANIZATION", "org")
    client = FakeClient(
        ("qualitygates/project_status", HttpResponse(200, body({"projectStatus": {"status": "OK", "conditions": []}})))
    )
    code = sonar.main(["gate", "--project", PROJECT, "--pr", "1"], client=client)
    assert code == 0
    assert json.loads(capsys.readouterr().out) == {"ok": True, "status": "OK", "conditions": []}


def test_main_backlog_prints_issues(monkeypatch, capsys):
    monkeypatch.setenv("SONAR_TOKEN", "t")
    client = FakeClient(("issues/search", HttpResponse(200, body({"issues": []}))), ("hotspots/search", HttpResponse(200, body({"hotspots": []}))))
    code = sonar.main(["backlog", "--project", PROJECT, "--limit", "5"], client=client)
    assert code == 0
    assert json.loads(capsys.readouterr().out) == {"ok": True, "issues": []}


def test_main_has_analysis_prints_json(monkeypatch, capsys):
    monkeypatch.setenv("SONAR_TOKEN", "t")
    client = FakeClient(("project_analyses/search", HttpResponse(200, body({"analyses": [{}]}))))
    code = sonar.main(["has-analysis", "--project", PROJECT], client=client)
    assert code == 0
    assert json.loads(capsys.readouterr().out) == {"ok": True, "analyzed": True}
