"""SonarQube Cloud gatekeeper queries.

CLI: ``python -m nightlist.sonar gate|pr-issues|backlog ...`` prints JSON. All requests go to
SonarQube Cloud (``https://sonarcloud.io``) with ``Authorization: Bearer $SONAR_TOKEN`` and
organization ``$SONAR_ORGANIZATION``, through an injectable HTTP client so tests need no network.

* ``gate --project KEY --pr N``  the quality gate status for a pull request. A 404 or no
  analysis yet is reported as ``"PENDING"`` rather than an error.
* ``pr-issues --project KEY --pr N``  open issues and TO_REVIEW security hotspots on a PR.
* ``backlog --project KEY --limit N``  open VULNERABILITY issues and TO_REVIEW hotspots on the
  main branch, most severe first.
* ``findings --project KEY --limit N``  open findings on the main branch (vulnerabilities and
  bugs first, then most severe), plus any failed quality gate conditions with their actual value
  and threshold. Read-only: used to put real SonarQube findings in a Tirion brief without a Sonar
  Cloud session.

Without ``SONAR_TOKEN`` set, every command prints ``{"ok": false, "error": "SONAR_TOKEN is not
set"}`` and exits 0: a missing token must not crash the night.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence
from urllib.parse import urlencode

BASE_URL = "https://sonarcloud.io"

_SEVERITY_ORDER = {"BLOCKER": 5, "CRITICAL": 4, "MAJOR": 3, "MINOR": 2, "INFO": 1}
_HOTSPOT_SEVERITY_ORDER = {"HIGH": 5, "MEDIUM": 3, "LOW": 1}


class SonarError(RuntimeError):
    pass


@dataclass(frozen=True)
class HttpResponse:
    status: int
    body: str = ""


# A client takes a full URL and headers and returns the response; swapped out in tests so no
# network call is made.
Client = Callable[[str, Mapping[str, str]], HttpResponse]


def make_client(timeout: int = 30) -> Client:
    def fetch(url: str, headers: Mapping[str, str]) -> HttpResponse:
        request = urllib.request.Request(url, headers=dict(headers))
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed https host
                return HttpResponse(response.status, response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return HttpResponse(exc.code, exc.read().decode("utf-8") if exc.fp else "")
        except urllib.error.URLError as exc:
            raise SonarError(f"cannot reach {BASE_URL}: {exc.reason}") from exc

    return fetch


def _strip_project(component: str, project: str) -> str:
    prefix = f"{project}:"
    return component[len(prefix):] if component.startswith(prefix) else component


def _issue_line(issue: Mapping[str, Any]) -> int | None:
    if isinstance(issue.get("line"), int):
        return issue["line"]
    text_range = issue.get("textRange")
    if isinstance(text_range, Mapping) and isinstance(text_range.get("startLine"), int):
        return text_range["startLine"]
    return None


def _format_issue(issue: Mapping[str, Any], project: str) -> dict[str, Any]:
    return {
        "rule": issue.get("rule", ""),
        "severity": issue.get("severity", ""),
        "file": _strip_project(str(issue.get("component", "")), project),
        "line": _issue_line(issue),
        "message": issue.get("message", ""),
    }


def _format_hotspot(hotspot: Mapping[str, Any], project: str) -> dict[str, Any]:
    return {
        "rule": hotspot.get("ruleKey", ""),
        "severity": hotspot.get("vulnerabilityProbability", ""),
        "file": _strip_project(str(hotspot.get("component", "")), project),
        "line": hotspot.get("line"),
        "message": hotspot.get("message", ""),
    }


def _severity_rank(item: Mapping[str, Any]) -> int:
    severity = item.get("severity", "")
    return max(_SEVERITY_ORDER.get(severity, 0), _HOTSPOT_SEVERITY_ORDER.get(severity, 0))


class Sonar:
    def __init__(
        self,
        token: str,
        organization: str = "",
        client: Client | None = None,
        base_url: str = BASE_URL,
    ):
        self.token = token
        self.organization = organization
        self.client = client or make_client()
        self.base_url = base_url

    def _get(self, path: str, params: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
        query = {k: v for k, v in params.items() if v not in (None, "")}
        if self.organization:
            query.setdefault("organization", self.organization)
        url = f"{self.base_url}{path}?{urlencode(query)}"
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/json"}
        response = self.client(url, headers)
        if not response.body:
            return response.status, {}
        try:
            return response.status, json.loads(response.body)
        except json.JSONDecodeError:
            return response.status, {}

    def gate(self, project: str, pr: str | int) -> dict[str, Any]:
        """The quality gate status for a pull request: OK, ERROR, NONE or PENDING."""
        status, data = self._get("/api/qualitygates/project_status", {"projectKey": project, "pullRequest": pr})
        if status == 404:
            return {"status": "PENDING", "conditions": []}
        if status != 200:
            raise SonarError(f"quality gate request failed ({status})")
        project_status = data.get("projectStatus", {})
        gate_status = project_status.get("status")
        if not gate_status:
            return {"status": "PENDING", "conditions": []}
        return {"status": gate_status, "conditions": project_status.get("conditions", [])}

    def pr_issues(self, project: str, pr: str | int) -> list[dict[str, Any]]:
        """Open issues plus TO_REVIEW security hotspots on a pull request."""
        _, issues_data = self._get(
            "/api/issues/search",
            {"componentKeys": project, "pullRequest": pr, "resolved": "false", "ps": 50},
        )
        _, hotspots_data = self._get(
            "/api/hotspots/search",
            {"projectKey": project, "pullRequest": pr, "status": "TO_REVIEW"},
        )
        items = [_format_issue(issue, project) for issue in issues_data.get("issues", [])]
        items += [_format_hotspot(hotspot, project) for hotspot in hotspots_data.get("hotspots", [])]
        return items

    def backlog(self, project: str, limit: int = 20) -> list[dict[str, Any]]:
        """Open VULNERABILITY issues and TO_REVIEW hotspots on the main branch, most severe first."""
        _, issues_data = self._get(
            "/api/issues/search",
            {"componentKeys": project, "types": "VULNERABILITY", "resolved": "false", "ps": limit},
        )
        _, hotspots_data = self._get(
            "/api/hotspots/search",
            {"projectKey": project, "status": "TO_REVIEW", "ps": limit},
        )
        items = [_format_issue(issue, project) for issue in issues_data.get("issues", [])]
        items += [_format_hotspot(hotspot, project) for hotspot in hotspots_data.get("hotspots", [])]
        items.sort(key=_severity_rank, reverse=True)
        return items[:limit]

    def findings(self, project: str, limit: int = 10) -> dict[str, Any]:
        """Open findings on the project's main branch (vulnerabilities and bugs first, then most
        severe, first ``limit``), plus any failed quality gate conditions with their actual value
        and threshold. Fetches up to 100 of each from the server (its own order says nothing about
        severity or type) so sorting before the ``limit`` cut does not drop a vulnerability behind
        a page of code smells."""
        fetch_limit = max(limit, 100)
        issues_status, issues_data = self._get(
            "/api/issues/search",
            {"componentKeys": project, "resolved": "false", "ps": fetch_limit},
        )
        if issues_status != 200:
            raise SonarError(f"issues request failed ({issues_status})")
        hotspots_status, hotspots_data = self._get(
            "/api/hotspots/search",
            {"projectKey": project, "status": "TO_REVIEW", "ps": fetch_limit},
        )
        if hotspots_status != 200:
            raise SonarError(f"hotspots request failed ({hotspots_status})")
        ranked: list[tuple[int, dict[str, Any]]] = []
        for issue in issues_data.get("issues", []):
            priority = 1 if issue.get("type") in ("VULNERABILITY", "BUG") else 0
            ranked.append((priority, _format_issue(issue, project)))
        for hotspot in hotspots_data.get("hotspots", []):
            ranked.append((1, _format_hotspot(hotspot, project)))
        ranked.sort(key=lambda pair: (pair[0], _severity_rank(pair[1])), reverse=True)
        findings_list = [item for _, item in ranked][:limit]

        status, gate_data = self._get("/api/qualitygates/project_status", {"projectKey": project})
        failed_conditions: list[dict[str, Any]] = []
        if status == 200:
            conditions = gate_data.get("projectStatus", {}).get("conditions", [])
            failed_conditions = [
                {
                    "metric": condition.get("metricKey", ""),
                    "actual": condition.get("actualValue", ""),
                    "threshold": condition.get("errorThreshold", ""),
                }
                for condition in conditions
                if condition.get("status") == "ERROR"
            ]
        return {"findings": findings_list, "failed_conditions": failed_conditions}


def main(argv: Sequence[str] | None = None, client: Client | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.sonar")
    sub = parser.add_subparsers(dest="command", required=True)

    gate = sub.add_parser("gate", help="quality gate status for a pull request")
    gate.add_argument("--project", required=True)
    gate.add_argument("--pr", required=True)

    pr_issues = sub.add_parser("pr-issues", help="open issues and hotspots on a pull request")
    pr_issues.add_argument("--project", required=True)
    pr_issues.add_argument("--pr", required=True)

    backlog = sub.add_parser("backlog", help="open vulnerabilities and hotspots on the main branch")
    backlog.add_argument("--project", required=True)
    backlog.add_argument("--limit", type=int, default=20)

    findings = sub.add_parser("findings", help="open findings and failed gate conditions on the main branch")
    findings.add_argument("--project", required=True)
    findings.add_argument("--limit", type=int, default=10)

    args = parser.parse_args(argv)

    token = os.environ.get("SONAR_TOKEN", "").strip()
    if not token:
        print(json.dumps({"ok": False, "error": "SONAR_TOKEN is not set"}))
        return 0

    sonar = Sonar(token, os.environ.get("SONAR_ORGANIZATION", "").strip(), client)
    try:
        if args.command == "gate":
            result: dict[str, Any] = sonar.gate(args.project, args.pr)
        elif args.command == "pr-issues":
            result = {"issues": sonar.pr_issues(args.project, args.pr)}
        elif args.command == "backlog":
            result = {"issues": sonar.backlog(args.project, args.limit)}
        else:
            result = sonar.findings(args.project, args.limit)
    except SonarError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    print(json.dumps({"ok": True, **result}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
