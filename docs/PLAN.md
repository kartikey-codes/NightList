# NightList plan

**Rules:** only `@future-agi/*` Omega packages (never `@omega/*`). TypeScript lives in `orchestrator/` and is
Omega-only; everything else is Python in `nightlist/`, called as subprocesses that print JSON.

## Layout
```
orchestrator/ (TS, Omega only)
  main.ts            entry point: supervisor + gateway
  workflow.ts        crash-safe nightly workflow (cookbook 39)
  agents/            intake, planner, builder, gatekeeper, reporter
  supervisor.ts      scheduler (cookbook 41), 06:00 stop, restart loop
  telegram.ts        gateway, allow-list, buttons (cookbook 64)
  py.ts              runs `python -m nightlist.<cmd>` and parses the JSON it prints
nightlist/ (Python; each module has a CLI that prints JSON)
  config.py  log.py  state.py            (step 1)
  parse_list.py  repos.py  sonar.py  github.py  report.py  tirion_task.py
tests/python, tests/ts
data/ (gitignored): state/tasks.json, state/checkpoints/<night>.json, state/prs.json
runs/ (gitignored): night-<date>.log (timestamped text), events.jsonl
```

## Data files
All state writes go to a temp file and are then renamed (`os.replace`); the last good copy is kept as `.bak`.
- **Task queue** (`tasks.json`): `id` (hash of date, repo and text), repo, text, lane (user or security), status
  (queued, running, built, gated, ready, failed, carried), `reason`, `attempts`, `branch` (`nightlist/<id>`),
  `pr_url`, `carried_from`.
- **Checkpoints:** per night and per task, the last completed step (planned, worktree, built, tests, secrets_scan,
  pr_opened, gate_waiting, gate_passed), with its outputs (commit SHA, PR number).
- **Log:** `2026-12-21T22:00:03Z [agent] task=<id> message` in `runs/night-<date>.log`, plus the same entries as
  JSON lines in `runs/events.jsonl`. A night belongs to the date it started on.

## Agents and hand-offs
1. **Intake:** Telegram message -> `parse_list` -> tasks. Unknown repos are rejected with a reply. Duplicates are
   ignored by id.
2. **Planner:** loads the queue plus carry-overs, adds the security lane (top N SonarQube vulnerabilities and
   hotspots per repo, K repos per night, rotating), orders tasks, enforces the budget and the 06:00 stop, and leaves
   the rest `carried` with a reason.
3. **Builder:** worktree per task, writes `task.md`, runs `tirion --prompt @task.md --format result-json
   --prompt-permission-mode fail-on-ask --session-id <id> --resume-existing --cd <wt>`, parses the result, commits.
4. **Gatekeeper:** runs the target repo's tests and a secrets scan, pushes the branch and opens the PR (looking up an
   existing PR by branch first), polls the SonarQube Cloud Web API for the gate (no Vortex), and on failure sends one
   retry to Builder. A PR is "ready" only when tests and the gate both pass.
5. **Reporter:** morning Telegram summary and HTML report; answers questions from the log, events and state.
   Approve/Reject inline buttons; approve re-checks the gate and merges only if it passed.

## Telegram chat
- The gateway drops any message or callback whose user id isn't `TELEGRAM_ALLOWED_USER_ID`.
- Messages starting with "tonight:" go to Intake; others go to the Reporter Q&A agent (read-only tools).
- Callbacks: `approve:<pr>` and `reject:<pr>`.

## Idempotence and restart
- The workflow checks the checkpoint before every step and skips finished ones.
- Branch name and PR lookup prevent duplicate PRs.
- Tirion's `--session-id` with `--resume-existing` lets a killed build continue.
- A task found `running` at startup resumes from its last checkpoint.

## Build order
Each step ships with tests, coverage on new code at least 80%, and a green gate.
1. Deps, `.env.example`, `config.py`, `log.py`, `state.py`, `py.ts`.
2. `parse_list.py` and `repos.py`, with fixtures.
3. `sonar.py` and `github.py` (mocked HTTP).
4. Task queue and checkpoint store, with the resume logic.
5. TS workflow skeleton with stub agents, end to end on fake adapters.
6. Planner, including the security lane and the 06:00 stop.
7. Builder, with Tirion called through a fake binary in tests.
8. Gatekeeper, with the retry and gate polling.
9. Telegram gateway: allow-list, intake and buttons.
10. Reporter: summary, HTML and Q&A.
11. Supervisor: schedule, restart loop, soak with fakes, README.

## Pull-the-plug tests
- **Unit:** for each step N, simulate a crash after N, resume, assert no step repeats and no second PR is created.
- **Integration:** run the workflow with fake Tirion, GitHub and Sonar adapters, `kill -9` at random points,
  restart, and check the end state matches an uninterrupted run (fake call counts).
- **Torn write:** a half-written temp file leaves the last good state loadable (covered in `tests/python/test_state.py`).
- **Manual:** kill the supervisor while the real Tirion is running, restart, confirm the session resumes.
