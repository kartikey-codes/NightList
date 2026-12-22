Follow-up to step 9f, after review. Edit files directly with your edit tools (no helper patch scripts).

1. `Sonar.findings` asks the server for `limit` issues in the server's own order and sorts them afterwards, so with 25 code smells the vulnerabilities can be missing. Ask for 100, sort, then cut to `limit`.
2. It ignores the HTTP status, so a wrong token looks like "no findings". A status other than 200 on issues or hotspots raises SonarError with the status and no token in the text.
3. The word match misses plurals: "code smells", "hotspots", "quality gates". Fix and test each word in singular and plural.
4. With no finding and no failed condition the section says "SonarQube reports no open findings and no failed gate condition."
5. `message` is a new field on a task. Check that it survives nightlist/queue.py: add a task with a message, read it back, and mark it. Add the test, and the fix if it gets lost.
6. If they are missing, add tests for builderStep: a task that mentions SonarQube gets the section, an ordinary task makes no Sonar call, a failed lookup logs one line and the task still runs.

Run only `npx vitest run tests/ts/builder.test.ts --maxWorkers=1`, the test file that holds the builderStep tests with `-t` for these tests, and `.venv/bin/python -m pytest -q`. Fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
