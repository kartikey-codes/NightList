# NightList architecture (target)

Day:   Telegram list  ->  Intake agent  ->  task queue (+ GitHub issues labelled `tonight`)
Night: Planner  ->  [Builder (Tirion, worktree per task)  ->  Gatekeeper (tests, secrets scan,
       PR, SonarQube gate)] x N  ->  carry-over  ->  Reporter
       Security lane: open SonarQube vulnerabilities and hotspots in every registered repo
       become tasks every night.
Morning: Telegram summary (+ Approve buttons) and runs/reports/<date>.html

Every step is an Omega workflow checkpoint, so a killed run resumes where it stopped and
never opens a PR twice.

## Foundations (build step 1)

- `nightlist/config.py`: typed settings from `.env` plus the environment (environment wins); reports every
  missing or malformed value at once. `python -m nightlist.config` prints the settings with secrets redacted.
- `nightlist/log.py`: append-only `runs/night-<date>.log` lines (`2026-12-21T22:00:03Z [agent] task=<id> msg`)
  and JSON lines in `runs/events.jsonl`, fsynced per write.
- `nightlist/state.py`: JSON store that writes a temp file, then `os.replace`; falls back to the `.bak` copy if the
  main file is unreadable. A half-written temp file is never read.
- `orchestrator/py.ts`: `runPy("<module>", args)` runs `python -m nightlist.<module>`, parses the JSON on stdout,
  and throws typed errors (`PyUsageError`, `PySpawnError`, `PyTimeoutError`, `PyExitError`, `PyOutputError`).

See `docs/PLAN.md` for the layout, data files, agents and build order.
