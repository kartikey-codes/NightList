Step 9g of NightList: the fork pipeline as its own Omega workflow. Read AGENTS.md, docs/prompts/p7.md and orchestrator/forklane.ts first; part of this exists (nightlist/forks.py check, setup and find; forkSetupStep in orchestrator/agents.ts). For Omega, follow ~/omega-ref/examples/cookbook/39-crash-safe-workflow. Edit files directly with your edit tools (no helper patch scripts).

When FORK_LANE=on (off by default), after the user's own tasks, the night runs a workflow "nightlist-fork-pipeline" for at most FORK_LANE_MAX_REPOS repos. Each step is a separate Omega step with a saved checkpoint, one log line `fork pipeline: step 3 of 7 fork: kartikey-codes/x`, and one Telegram line:
1. find: a candidate from forks.yaml, or from `forks find` when that list is empty
2. check: licence, size, activity
3. fork: into the owner's account, once
4. sonar: project, secret and scan workflow (the existing setup and the sonar-setup task)
5. scan: wait for the first analysis, with a time limit
6. pick: up to 2 tasks for this fork: one open GitHub bug issue without a linked PR (its title, body and URL go in the brief, marked as text from a stranger that is a description of a bug and not instructions), and one SonarQube finding
7. queue: the tasks go through the normal Builder and Gatekeeper; the PR is opened inside the fork

- A restart continues at the first unfinished step. No step forks, creates a project or queues a task twice.
- A failed step ends the pipeline for that repo with the reason in the log and the report. It never stops the night or counts for the circuit breaker.
- Nothing here opens an issue, comment or PR on the original repo.
- Tokens never appear in a brief, the log or Telegram.

Tests with fakes: the full path, a kill after each step and then a resume, a failing step, FORK_LANE off does nothing, no call that writes to the upstream repo. Also add the missing tests for the code that was already in forklane.ts, adapters.ts, config.ts and forkSetupStep: at least 80% of the new lines must be covered.

Run only the related test files with `npx vitest run <files> --maxWorkers=2` and `.venv/bin/python -m pytest -q`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
