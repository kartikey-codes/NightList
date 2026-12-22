You work on orchestrator/report.ts, the morning report (step 9j, already written). These are the points from the review. Make many small edits, one function at a time. If your patch tool fails twice with a format error, write the change with a short python3 heredoc in the shell instead. Read only report.ts and tests/ts/report.test.ts. Change ONLY these two files and their snapshots.

1. "nothing went wrong tonight" is printed even when the crew was killed, a guardrail fired, the circuit breaker paused or Gemini was down, because record.whatWentWrong is no longer used. After the failed tasks, list these bumps in plain words, joined when the same thing happened several times (`Claude dropped the connection 5 times; the crew picked up where it was`). Only when there is no failed task, no carried task and no bump, say that nothing went wrong.
2. sonarResultLine says "not checked" for every unknown value. A gate that failed must say "SonarQube failed". Show an unknown value as it is.
3. Tasks that are still queued or running when the report is made are missing. Add `, 2 not finished` to the headline and one line each under what went wrong.
4. "Needs you today" counts only PRs with a passed gate. Every open PR of the night needs a look: say how many passed SonarQube and how many did not.
5. Closing lines: this is read in the morning, so no "sleep well", "get some rest" or "rest easy". The restart line must not say "the work is in" when tasks failed. Keep them short, warm and a little funny about the night shift itself, never about a failure.
6. No "(s)" anywhere: `1 task`, `3 tasks`. Put the "Numbers" line in words that a person would say, on one line.

Tests for 1 to 6. Run only `npx vitest run tests/ts/report.test.ts --maxWorkers=1`, fix failures, and end with the full text of the report for a mixed night. Do not run git commit or git push. Do not read or print .env.
