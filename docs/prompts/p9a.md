Step 9a of NightList: two fixes after the 22 Dec night run. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts). Another session is changing orchestrator/night.ts, its test and .env.example at the same time, so do not touch those three files.

A. The secrets scan must only judge what the task added.
The Gatekeeper runs `tirion secrets scan --json <worktree>` over the whole repo and treats every non-zero exit as a secret. It blocked tasks for secrets the repo already had, and for files the scan could not read (exit 1 with 0 findings).
1. nightlist/github.py: `added_lines(worktree, base)` and a CLI command `added-lines --worktree W --base B` that prints {"ok": true, "files": {"path": [[first, last], ...]}}: the line ranges each committed file gained since it left origin/<base> (three-dot diff, renames off). Skip deleted files and symlinks. A changed binary file is listed with an empty list. Paths with spaces or brackets must work.
2. GitOps.addedLines in orchestrator/types.ts, the adapter in orchestrator/adapters.ts, and the fake in tests/ts/helpers.ts.
3. orchestrator/guardrails.ts runSecretsScan takes an optional `added` map. With it, scan only those files (`--include <glob>`, repeatable; escape glob characters; at most 200 files per call; no files means nothing to scan), and block only when a finding's line is inside an added range. gatekeeperStep in orchestrator/agents.ts passes it, with base `task.base ?? "main"`.
4. The JSON is {"data": {"complete": bool, "selected_files": n, "findings": [{"path","line","name"}], "omitted_findings": n, "diagnostics": [{"path","code","skipped"}]}}. The reason names what and where, for example `1 secret(s): GitHub Token in a.ts:5`, and never contains a value.
5. Fail closed: a diagnostic with skipped=false blocks with a clear reason, except code `unsupported_text_encoding` (images, fonts). Also block when omitted_findings > 0, when fewer files were selected than asked for, and when the result is incomplete without saying why. Output that is not JSON keeps today's behaviour.
6. In the GUARDRAILS list, update the "Secrets scan" text, and change "Circuit breaker" to say it pauses new tasks (default 30 min) after a streak of failures (default 3).

B. Never commit node_modules. commit_all in nightlist/github.py leaves out every node_modules folder at any depth. A task that changed nothing else has ahead = 0.

Tests: tests/ts/guardrails.test.ts for A3 to A5, tests/python/test_github_real_git.py (real git) for A1 and B.

Run only `npx vitest run tests/ts/guardrails.test.ts --maxWorkers=2` and `.venv/bin/python -m pytest -q`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
