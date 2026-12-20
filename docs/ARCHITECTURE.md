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

## The thin end-to-end slice (build step 2)

- `nightlist/parse_list.py` + `repos.py`: a `tonight:` message becomes tasks `{id, repo, title, details}`; unknown repos come back as `unclear`.
- `nightlist/queue.py`: `data/state/tasks.json` (atomic, locked). `status` is where a task is in its life; `step`
  (worktree, tirion, built, pr_opened) is the checkpoint, the last step that finished.
- `nightlist/github.py`: clone/fetch, one git worktree per task on `nightlist/<id>`, commit, push (only `nightlist/*`),
  one DRAFT PR per branch (an existing PR is reused).
- `orchestrator/builder.ts` runs `tirion --prompt @task.md --format result-json ...` with a minimal env and saves
  `runs/tasks/<id>/tirion.json`; exit 75 is retried, 143 is a timeout.
- `orchestrator/agents.ts` (Intake, Planner, Builder, Gatekeeper, Reporter) and `night.ts` (an Omega workflow:
  planner -> executor -> reporter). The queue checkpoint, not the workflow graph, is what makes a restart safe:
  every step checks it first, so Tirion is not re-run and no second PR is opened.
- `telegram.ts` (Omega gateway long polling, one allowed user) and `main.ts` (`bot`, `night`, `resume`; scheduler in
  `scheduler.ts`).

See `docs/PLAN.md` for the layout, data files, agents and build order.
