Step 9b of NightList: keep the night going, and make the run log easy to read. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts). Another session is changing the other files at the same time: change ONLY orchestrator/night.ts, tests/ts/night.test.ts and .env.example.

1. Circuit breaker: after CIRCUIT_BREAKER_FAILURES failures in a row (default 3) it now stops all new tasks and the night ends early. Instead, pause for CIRCUIT_BREAKER_PAUSE_MIN minutes (new, default 30; an invalid or negative value means 30, 0 means no wait), reset the count, and carry on with the next task.
   - Log `guardrail: circuit breaker: 3 failures in a row, pausing 30 min` and later `circuit breaker: resuming after the pause`. Telegram gets one warning per pause: `Circuit breaker: 3 failures in a row. Pausing 30 min, then carrying on.`
   - Wait only when there is another new task to start; a task already in flight does not wait. Sleep in steps of at most idleWaitMs through options.sleep, and count the remaining time down instead of re-reading the clock, so a frozen test clock cannot loop forever.
   - If shouldStop becomes true during the pause, stop waiting, do not log "resuming", and carry the remaining tasks over as the stop time already does.
2. While the night waits with nothing to do, log `idle, nothing left to do (N min into the night)` every 15 minutes instead of once an hour.
3. The last log line of every run: `Night shift finished, status=completed, 6h09m, 2 done, 1 failed, 1 carried`. The counts cover only the tasks this run worked on. Add ` (circuit breaker paused it 1x)` when it paused. If the run ends with an error, write status=failed and rethrow. A Crash (a killed run in the tests) writes no such line. Export the function that builds the line and test it.
4. .env.example: describe both circuit breaker keys.

Tests with the fake clock and options.sleep: the pause then carrying on, the stop time during a pause, both env keys, the idle line, and the last line for completed, failed and killed runs. Replace the old test that expects the breaker to carry the rest.

Run only `npx vitest run tests/ts/night.test.ts --maxWorkers=2`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
