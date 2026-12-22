Two follow-ups in orchestrator/demo.ts. Change only this file and tests/ts/demo.test.ts.

1. waitForTirionStart: the "running tirion" log line is written just before the fake Tirion process starts, so the kill can still come before Tirion has really started (this failed on GitHub Actions: tirion was launched 1 time for task 2, expected 2). Also wait until calls.log (paths.tirionCallsLog) has a line for that task's session id (use tirionCallCount) before returning true. Keep one deadline for both and raise it to 60 seconds.
2. demoLogHighlights still sends text read from the log file to the console. Print only text built in the code: read events.jsonl, and for each event that matches (task started, resuming from checkpoints, picked up again, task done), print a fixed label plus the task id taken from the demo's own list of task ids, never a string from the file. Remove sanitizeLine if it is no longer used.

Add or update one test for each. Run only: npx vitest run tests/ts/demo.test.ts --maxWorkers=1, and npm run pull-the-plug. Then stop and summarise.
