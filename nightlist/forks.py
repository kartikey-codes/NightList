"""The fork lane: ``forks.yaml``, candidate checks, and fork setup.

Behind the ``FORK_LANE`` switch (default off, see :func:`fork_lane_enabled`), the night crew can
fork a small open-source repo into ``kartikey-codes``, put it on SonarQube Cloud, and work its
findings as ordinary fork-lane tasks. Upstream PRs are out of scope here: see ``forks.yaml``'s
``forks:`` list and the morning report/Approve flow (section C of the fork-lane brief).

``forks.yaml`` (repo root, committed, may be missing) has two flat lists, same shape as
``repos.yaml``:

* ``candidates:``  entries ``{upstream: owner/name, why: one line}`` the user adds by hand.
* ``forks:``  entries ``{name, github, path, sonar_project_key, upstream, created_at, status}``
  the crew maintains. ``forks.yaml`` is the only file the crew writes besides its own state, and
  only through :func:`save_forks_file`'s atomic write.

Candidate checks (``check``) and fork setup (``setup``) both go through an injectable ``gh``
runner (reusing :mod:`nightlist.github`'s ``Runner``) so tests need no network. Setup is
idempotent: each step is checkpointed in ``data/state/forks.json`` (a :class:`JsonStore`) so a
restart resumes instead of repeating work.

CLI: ``python -m nightlist.forks [--file forks.yaml] check --upstream owner/name``,
``setup --upstream owner/name`` or ``find [--max-repos N] [--max-issues N]``.

``find`` is read-only: it searches GitHub (``gh api search/...``) for small, active repos with
open ``bug`` issues that have no linked pull request yet, best ones first. It never forks a
repo, writes ``forks.yaml``, or posts anything.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence
from urllib.parse import quote, urlencode

from nightlist.github import CmdResult, Runner, make_runner
from nightlist.pathguard import PathEscapesBase, resolve_within
from nightlist.sonar import BASE_URL as SONAR_BASE_URL
from nightlist.sonar import HttpResponse
from nightlist.state import JsonStore

DEFAULT_FILE = "forks.yaml"
DEFAULT_STATE_FILE = "data/state/forks.json"
FORK_ORG = "kartikey-codes"
MAX_SIZE_KB = 50 * 1024
STALE_DAYS = 180


class ForksFileError(ValueError):
    """``forks.yaml`` is malformed."""


class ForksError(RuntimeError):
    """A candidate check or a setup step failed."""


def fork_lane_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """``FORK_LANE=on`` turns the lane on; anything else (including unset) is off."""
    source = environ if environ is not None else os.environ
    return source.get("FORK_LANE", "off").strip().lower() == "on"


def fork_lane_max_repos(environ: Mapping[str, str] | None = None) -> int:
    """``FORK_LANE_MAX_REPOS``, default 2; a non-positive or unparsable value falls back to 2."""
    source = environ if environ is not None else os.environ
    raw = source.get("FORK_LANE_MAX_REPOS", "").strip()
    try:
        value = int(raw) if raw else 2
    except ValueError:
        return 2
    return value if value > 0 else 2


@dataclass(frozen=True)
class Candidate:
    upstream: str
    why: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class ForkEntry:
    name: str
    github: str
    upstream: str
    path: str = ""
    sonar_project_key: str = ""
    created_at: str = ""
    status: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class ParsedForksFile:
    candidates: list[Candidate]
    forks: list[ForkEntry]


def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    return value.split(" #", 1)[0].strip()


def _parse_sections(text: str) -> dict[str, list[dict[str, str]]]:
    """Every top-level ``key:`` becomes a section of ``- key: value`` entry dicts."""
    sections: dict[str, list[dict[str, str]]] = {}
    current: list[dict[str, str]] | None = None
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.rstrip()
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if not raw[0].isspace() and stripped.endswith(":") and stripped.count(":") == 1:
            current = sections.setdefault(stripped[:-1].strip(), [])
            continue
        if current is None:
            continue
        if stripped.startswith("- "):
            current.append({})
            stripped = stripped[2:].strip()
        if not current:
            raise ForksFileError(f"line {number}: expected '- key: value'")
        key, sep, value = stripped.partition(":")
        if not sep or not key.strip():
            raise ForksFileError(f"line {number}: expected 'key: value', got {stripped!r}")
        current[-1][key.strip()] = _unquote(value)
    return sections


def parse_forks_file(text: str) -> ParsedForksFile:
    sections = _parse_sections(text)
    candidates = []
    for entry in sections.get("candidates", []):
        if not entry.get("upstream"):
            raise ForksFileError(f"every candidate needs upstream, got {entry}")
        candidates.append(Candidate(upstream=entry["upstream"], why=entry.get("why", "")))
    forks = []
    for entry in sections.get("forks", []):
        if not entry.get("name") or not entry.get("github") or not entry.get("upstream"):
            raise ForksFileError(f"every fork needs name, github and upstream, got {entry}")
        forks.append(
            ForkEntry(
                name=entry["name"],
                github=entry["github"],
                upstream=entry["upstream"],
                path=entry.get("path", ""),
                sonar_project_key=entry.get("sonar_project_key", ""),
                created_at=entry.get("created_at", ""),
                status=entry.get("status", ""),
            )
        )
    return ParsedForksFile(candidates=candidates, forks=forks)


def load_forks_file(path: str | Path = DEFAULT_FILE, *, allowed_base: str | Path | None = None) -> ParsedForksFile:
    """``forks.yaml`` may be missing: that is an empty file, not an error.

    ``allowed_base`` (Python callers and tests only, never the command line) overrides the
    default base folder -- the current working directory -- that ``path`` must resolve inside.
    """
    file = Path(path)
    if not file.is_file():
        return ParsedForksFile(candidates=[], forks=[])
    try:
        resolved = resolve_within(file, allowed_base)
    except PathEscapesBase as exc:
        raise ForksFileError(str(exc)) from exc
    return parse_forks_file(resolved.read_text(encoding="utf-8"))


def _render_value(value: str) -> str:
    return f'"{value}"' if value == "" or any(c in value for c in ":#'\"") else value


def render_forks_file(candidates: Sequence[Candidate], forks: Sequence[ForkEntry]) -> str:
    lines = ["candidates:"]
    if not candidates:
        lines[-1] += " []"
    for candidate in candidates:
        lines.append(f"  - upstream: {_render_value(candidate.upstream)}")
        lines.append(f"    why: {_render_value(candidate.why)}")
    lines.append("forks:")
    if not forks:
        lines[-1] += " []"
    for fork in forks:
        lines.append(f"  - name: {_render_value(fork.name)}")
        lines.append(f"    github: {_render_value(fork.github)}")
        lines.append(f"    upstream: {_render_value(fork.upstream)}")
        lines.append(f"    path: {_render_value(fork.path)}")
        lines.append(f"    sonar_project_key: {_render_value(fork.sonar_project_key)}")
        lines.append(f"    created_at: {_render_value(fork.created_at)}")
        lines.append(f"    status: {_render_value(fork.status)}")
    return "\n".join(lines) + "\n"


def save_forks_file(
    path: str | Path,
    candidates: Sequence[Candidate],
    forks: Sequence[ForkEntry],
    *,
    allowed_base: str | Path | None = None,
) -> None:
    """Write ``forks.yaml`` atomically: a temp file, fsync, then ``os.replace``.

    ``allowed_base`` (Python callers and tests only, never the command line) overrides the
    default base folder -- the current working directory -- that ``path`` must resolve inside.
    """
    file = Path(path)
    base_path = Path(allowed_base).resolve() if allowed_base is not None else Path.cwd().resolve()
    try:
        resolved = resolve_within(file, base_path)
    except PathEscapesBase as exc:
        raise ForksFileError(str(exc)) from exc
    resolved.parent.mkdir(parents=True, exist_ok=True)
    payload = render_forks_file(candidates, forks)
    tmp = resolved.with_name(resolved.name + ".tmp")
    try:
        resolve_within(tmp, base_path)
    except PathEscapesBase as exc:
        raise ForksFileError(str(exc)) from exc
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, resolved)


def add_fork_entry(
    path: str | Path, entry: ForkEntry, *, allowed_base: str | Path | None = None
) -> ParsedForksFile:
    """Add (or replace, matched by ``name``) ``entry`` in ``forks.yaml`` and save it."""
    parsed = load_forks_file(path, allowed_base=allowed_base)
    forks = [f for f in parsed.forks if f.name != entry.name] + [entry]
    save_forks_file(path, parsed.candidates, forks, allowed_base=allowed_base)
    return ParsedForksFile(candidates=parsed.candidates, forks=forks)


def _is_stale(pushed_at: str, now: datetime) -> bool:
    try:
        pushed = datetime.fromisoformat(pushed_at.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return True
    return (now - pushed).days > STALE_DAYS


def check_candidate(
    upstream: str,
    runner: Runner | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Check ``upstream`` (``owner/name``) against the fork-lane candidate rules via ``gh api``.

    Returns ``{"ok": True, "upstream", "name", "size_kb"}`` or ``{"ok": False, "upstream",
    "reason"}`` listing every failed rule; never raises for a well-formed ``gh api`` response.
    """
    run = runner or make_runner(os.environ.get("GITHUB_TOKEN"))
    result = run(["gh", "api", f"repos/{upstream}"], None)
    if result.code != 0:
        return {"ok": False, "upstream": upstream, "reason": f"gh api failed: {result.err or result.out}"}
    try:
        data = json.loads(result.out)
    except json.JSONDecodeError:
        return {"ok": False, "upstream": upstream, "reason": "gh api returned invalid JSON"}

    reasons: list[str] = []
    license_info = data.get("license") or {}
    spdx = license_info.get("spdx_id")
    if not spdx or spdx == "NOASSERTION":
        reasons.append("no OSI license")
    if data.get("archived"):
        reasons.append("archived")
    if _is_stale(data.get("pushed_at", ""), now or datetime.now(timezone.utc)):
        reasons.append("not pushed in the last 180 days")
    if not data.get("open_issues_count"):
        reasons.append("no open issues")
    size_kb = data.get("size", 0) or 0
    if size_kb > MAX_SIZE_KB:
        reasons.append(f"size {size_kb}KB over the {MAX_SIZE_KB}KB limit")

    if reasons:
        return {"ok": False, "upstream": upstream, "reason": "; ".join(reasons)}
    return {"ok": True, "upstream": upstream, "name": data.get("name") or upstream.rsplit("/", 1)[-1], "size_kb": size_kb}


def _unlinked_bug_issues(run: Runner, full_name: str, limit: int) -> list[dict[str, Any]]:
    """Open ``bug``-labelled issues of ``full_name`` with no linked pull request, via GitHub search."""
    query = f"repo:{full_name} type:issue state:open label:bug -linked:pr"
    result = run(["gh", "api", f"search/issues?q={quote(query)}&per_page={limit}"], None)
    if result.code != 0:
        raise ForksError(f"gh api search/issues for {full_name} failed: {result.err or result.out}")
    try:
        data = json.loads(result.out)
    except json.JSONDecodeError as exc:
        raise ForksError(f"gh api search/issues for {full_name} returned invalid JSON") from exc
    return [
        {
            "number": item.get("number"),
            "title": item.get("title", ""),
            "url": item.get("html_url", ""),
            "created_at": item.get("created_at", ""),
        }
        for item in data.get("items", [])[:limit]
    ]


def find_candidates(
    runner: Runner | None = None,
    now: datetime | None = None,
    max_repos: int = 10,
    max_issues_per_repo: int = 5,
) -> list[dict[str, Any]]:
    """Search GitHub (read-only) for small, active repos with open ``bug`` issues that have no
    linked pull request yet.

    Uses the same size/staleness/license rules as :func:`check_candidate`, via ``gh api
    search/repositories`` and, for each matching repo, ``gh api search/issues``. A repo with no
    such issues is dropped. Results are sorted best first: more matching issues, then more
    stars, then the repo name. Never forks, writes ``forks.yaml``, or posts anything.
    """
    run = runner or make_runner(os.environ.get("GITHUB_TOKEN"))
    now = now or datetime.now(timezone.utc)
    cutoff = (now - timedelta(days=STALE_DAYS)).strftime("%Y-%m-%d")
    repo_query = f"is:public archived:false fork:false size:<{MAX_SIZE_KB} pushed:>={cutoff}"
    result = run(
        ["gh", "api", f"search/repositories?q={quote(repo_query)}&sort=stars&order=desc&per_page={max_repos}"],
        None,
    )
    if result.code != 0:
        raise ForksError(f"gh api search/repositories failed: {result.err or result.out}")
    try:
        data = json.loads(result.out)
    except json.JSONDecodeError as exc:
        raise ForksError("gh api search/repositories returned invalid JSON") from exc

    candidates: list[dict[str, Any]] = []
    for item in data.get("items", [])[:max_repos]:
        full_name = item.get("full_name")
        if not full_name:
            continue
        license_info = item.get("license") or {}
        spdx = license_info.get("spdx_id")
        if not spdx or spdx == "NOASSERTION":
            continue
        issues = _unlinked_bug_issues(run, full_name, max_issues_per_repo)
        if not issues:
            continue
        candidates.append(
            {
                "repo": full_name,
                "stars": item.get("stargazers_count", 0) or 0,
                "size_kb": item.get("size", 0) or 0,
                "pushed_at": item.get("pushed_at", ""),
                "issues": issues,
            }
        )
    candidates.sort(key=lambda c: (-len(c["issues"]), -c["stars"], c["repo"]))
    return candidates


PostClient = Callable[[str, Mapping[str, str], Mapping[str, str]], HttpResponse]


def make_sonar_post_client(timeout: int = 30) -> PostClient:
    def post(url: str, headers: Mapping[str, str], data: Mapping[str, str]) -> HttpResponse:
        request = urllib.request.Request(url, data=urlencode(data).encode(), headers=dict(headers), method="POST")
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed https host
                return HttpResponse(response.status, response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return HttpResponse(exc.code, exc.read().decode("utf-8") if exc.fp else "")
        except urllib.error.URLError as exc:
            raise ForksError(f"cannot reach {SONAR_BASE_URL}: {exc.reason}") from exc

    return post


SecretRunner = Callable[[Sequence[str], str], CmdResult]


def make_secret_runner(token: str | None = None, timeout: int = 60) -> SecretRunner:
    """Like :func:`nightlist.github.make_runner`, but feeds ``value`` to the command's stdin."""
    env = {**os.environ}
    if token:
        env["GH_TOKEN"] = token
        env["GITHUB_TOKEN"] = token

    def run(args: Sequence[str], value: str) -> CmdResult:
        try:
            done = subprocess.run(
                list(args), input=value, env=env, capture_output=True, text=True, timeout=timeout, check=False
            )
        except FileNotFoundError as exc:
            raise ForksError(f"{args[0]} is not installed") from exc
        except subprocess.TimeoutExpired as exc:
            raise ForksError(f"{' '.join(args[:3])} timed out after {timeout}s") from exc
        return CmdResult(done.returncode, done.stdout.strip(), done.stderr.strip())

    return run


class ForkSetup:
    """Sets up a fork of ``upstream`` in ``kartikey-codes``, step by step, idempotently."""

    def __init__(
        self,
        runner: Runner | None = None,
        secret_runner: SecretRunner | None = None,
        sonar_client: PostClient | None = None,
        state: JsonStore | None = None,
        org: str = FORK_ORG,
        sonar_organization: str = "",
        sonar_token: str = "",
    ):
        self.run = runner or make_runner(os.environ.get("GITHUB_TOKEN"))
        self.secret_run = secret_runner or make_secret_runner(os.environ.get("GITHUB_TOKEN"))
        self.sonar_client = sonar_client or make_sonar_post_client()
        self.state = state or JsonStore(DEFAULT_STATE_FILE, default={})
        self.org = org
        self.sonar_organization = sonar_organization
        self.sonar_token = sonar_token

    # -- checkpoints ------------------------------------------------------------------------
    def _done(self, upstream: str, step: str) -> bool:
        return bool(self.state.load().get(upstream, {}).get(step))

    def _mark(self, upstream: str, step: str, **extra: Any) -> None:
        def change(data: Any) -> Any:
            if not isinstance(data, dict):
                data = {}
            entry = data.setdefault(upstream, {})
            entry[step] = True
            entry.update(extra)
            return data

        self.state.update(change)

    def fork_name(self, upstream: str) -> str:
        return upstream.rsplit("/", 1)[-1]

    def fork_github(self, upstream: str) -> str:
        return f"{self.org}/{self.fork_name(upstream)}"

    # -- steps --------------------------------------------------------------------------------
    def fork_repo(self, upstream: str) -> str:
        """``gh repo fork`` (step 1). Reuses the fork if it already exists."""
        fork = self.fork_github(upstream)
        if self._done(upstream, "forked"):
            return fork
        result = self.run(["gh", "repo", "fork", upstream, "--clone=false"], None)
        if result.code != 0 and "already exists" not in (result.err + result.out).lower():
            raise ForksError(f"gh repo fork {upstream} failed: {result.err or result.out}")
        self._mark(upstream, "forked", github=fork)
        return fork

    def enable_actions(self, upstream: str) -> None:
        """Enable GitHub Actions on the fork (step 2)."""
        if self._done(upstream, "actions_enabled"):
            return
        fork = self.fork_github(upstream)
        result = self.run(
            ["gh", "api", "-X", "PUT", f"repos/{fork}/actions/permissions", "-F", "enabled=true", "-f", "allowed_actions=all"],
            None,
        )
        if result.code != 0:
            raise ForksError(f"enabling actions on {fork} failed: {result.err or result.out}")
        self._mark(upstream, "actions_enabled")

    def create_sonar_project(self, upstream: str) -> str:
        """Create the SonarQube Cloud project (step 3). ``already exists`` counts as success."""
        name = self.fork_name(upstream)
        project_key = f"{self.org}_{name}"
        if self._done(upstream, "sonar_project_created"):
            return project_key
        headers = {"Authorization": f"Bearer {self.sonar_token}"}
        data = {"organization": self.sonar_organization, "project": project_key, "name": name}
        response = self.sonar_client(f"{SONAR_BASE_URL}/api/projects/create", headers, data)
        if response.status not in (200, 201) and "already exist" not in response.body.lower():
            raise ForksError(f"sonar project create for {project_key} failed ({response.status}): {response.body}")
        self._mark(upstream, "sonar_project_created", sonar_project_key=project_key)
        return project_key

    def set_secret(self, upstream: str) -> None:
        """Set ``SONAR_TOKEN`` on the fork (step 4), from stdin, never logged."""
        if self._done(upstream, "secret_set"):
            return
        if not self.sonar_token:
            raise ForksError("SONAR_TOKEN is not set")
        fork = self.fork_github(upstream)
        result = self.secret_run(["gh", "secret", "set", "SONAR_TOKEN", "--repo", fork], self.sonar_token)
        if result.code != 0:
            raise ForksError(f"setting SONAR_TOKEN on {fork} failed: {result.err or result.out}")
        self._mark(upstream, "secret_set")

    def setup(self, upstream: str) -> dict[str, Any]:
        """Run every step in order, skipping whichever are already checkpointed done."""
        fork = self.fork_repo(upstream)
        self.enable_actions(upstream)
        project_key = self.create_sonar_project(upstream)
        self.set_secret(upstream)
        return {
            "upstream": upstream,
            "name": self.fork_name(upstream),
            "github": fork,
            "sonar_project_key": project_key,
        }


def main(argv: Sequence[str] | None = None, setup: ForkSetup | None = None, runner: Runner | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.forks")
    parser.add_argument("--file", default=DEFAULT_FILE)
    sub = parser.add_subparsers(dest="command", required=True)

    check = sub.add_parser("check", help="check an upstream repo against the candidate rules")
    check.add_argument("--upstream", required=True)

    setup_cmd = sub.add_parser("setup", help="fork an upstream repo and put it on SonarQube Cloud")
    setup_cmd.add_argument("--upstream", required=True)

    sub.add_parser("candidates", help="list forks.yaml candidates not yet forked")

    find_cmd = sub.add_parser(
        "find", help="search GitHub for small active repos with open bug issues that have no linked PR"
    )
    find_cmd.add_argument("--max-repos", type=int, default=10)
    find_cmd.add_argument("--max-issues", type=int, default=5)

    args = parser.parse_args(argv)

    if args.command == "check":
        result = check_candidate(args.upstream, runner)
        print(json.dumps({"ok": result["ok"], **{k: v for k, v in result.items() if k != "ok"}}))
        return 0 if result["ok"] else 1

    if args.command == "find":
        try:
            found = find_candidates(runner, max_repos=args.max_repos, max_issues_per_repo=args.max_issues)
        except ForksError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 1
        print(json.dumps({"ok": True, "candidates": found}))
        return 0

    if args.command == "candidates":
        try:
            parsed = load_forks_file(args.file)
        except ForksFileError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 1
        forked = {f.upstream for f in parsed.forks}
        pending = [c.to_dict() for c in parsed.candidates if c.upstream not in forked]
        print(json.dumps({"ok": True, "candidates": pending}))
        return 0

    sonar_token = os.environ.get("SONAR_TOKEN", "").strip()
    if not sonar_token:
        print(json.dumps({"ok": False, "error": "SONAR_TOKEN is not set"}))
        return 1
    fork_setup = setup or ForkSetup(
        runner, sonar_organization=os.environ.get("SONAR_ORGANIZATION", "").strip(), sonar_token=sonar_token
    )
    try:
        result = fork_setup.setup(args.upstream)
    except ForksError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    try:
        add_fork_entry(
            args.file,
            ForkEntry(
                name=result["name"],
                github=result["github"],
                upstream=args.upstream,
                sonar_project_key=result["sonar_project_key"],
                created_at=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                status="setup",
            ),
        )
    except ForksFileError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    print(json.dumps({"ok": True, **result}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
