Follow-up to step 9e, after review. Edit files directly with your edit tools (no helper patch scripts). Change ONLY orchestrator/builder.ts and tests/ts/builder.test.ts.

1. The fresh session call has no `--resume-existing`. When NightList is killed and restarted, or the task is retried later, `nl-<task id>-r2` already exists and the call fails. Pass `--resume-existing` there too (it also creates a session that does not exist yet).
2. `runSonarFix` always resumes `nl-<task id>`. When the task was finished by the fresh session, resume `nl-<task id>-r2` instead. Decide this from the last saved entry in runs/tasks/<id>/tirion.json, so it still works after a restart. A missing or unreadable file means the normal session.
3. An error text that says the stream ended early ("stream ended before ...") is also a dropped reply. Add it to the retryable errors.

Tests for each of the three.

Run only `npx vitest run tests/ts/builder.test.ts --maxWorkers=2`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
