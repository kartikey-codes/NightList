Follow-up to step 9i, after review. Edit files directly with your edit tools (no helper patch scripts). Change ONLY orchestrator/night.ts, orchestrator/types.ts, nightlist/queue.py, tests/ts/night.test.ts and the tests for queue.py.

1. The retry marker is saved in the task's `gate` field. That field is the SonarQube result and the report prints it. Give the task its own optional field `retried_night` (types.ts, queue.py mark and storage) and leave `gate` alone. A queue file without the field still loads.
2. The night's key comes from the start time of this process, so a restart after midnight counts as a new night and allows another extra try. Use the night the run belongs to: the date of the start time minus 12 hours. Test: carried at 23:30, retried, killed, restarted at 00:30, not retried again.
3. Circuit breaker: the pause starts when the third failure happens. When the night already waited idle after that, or no task was there for two hours, a new task must not wait the full pause again: wait only for what is left. Keep the rule that a frozen test clock cannot loop forever. Test it.
4. Add the missing test: CIRCUIT_BREAKER_PAUSE_MIN set to "abc" and to "-5" pauses 30 minutes.

Run only `npx vitest run tests/ts/night.test.ts --maxWorkers=1` and the Python tests for queue.py. Fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
