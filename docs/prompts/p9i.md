Step 9i of NightList: try a carried or dropped task again in the same night. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts). Change ONLY orchestrator/night.ts, tests/ts/night.test.ts and .env.example.

Today a task whose Claude connection kept dropping is carried over to the next night, even when hours are left.

1. When the normal queue is empty and NIGHT_STOP_NEW_WORK has not passed, take the tasks this run carried over or failed because of a dropped connection, and try each one again: at most once per task per night, and not before RETRY_LATER_MIN minutes (default 30) after it ended. Do not retry tasks that failed for another reason (no changes, a guardrail, a failed gate, a protected file).
2. Requeue them the way the existing `/retry` command does, so the worktree and the Tirion session are used again. Do not write a second way to requeue.
3. Log `night: trying task <id> again (attempt 2 tonight)`. The report counts the last result only.
4. A restart must not give a task another extra try: remember it in the saved state of the run.
5. These retries respect the circuit breaker pause and the nightly usage cap like any other task.
6. Add RETRY_LATER_MIN=30 to .env.example with a one-line comment. 0 turns this off.

Tests with a fake clock: retried once and then done, fails again and is carried, other failures are not retried, too early waits, past the stop time does nothing, a restart does not retry twice, 0 turns it off.

Run only `npx vitest run tests/ts/night.test.ts --maxWorkers=2`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
