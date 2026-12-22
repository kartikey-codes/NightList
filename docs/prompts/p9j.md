Step 9j of NightList: a better morning report. Read AGENTS.md and orchestrator/report.ts first. Edit files directly with your edit tools (no helper patch scripts). Other sessions are changing night.ts, agents.ts, builder.ts and sonar.py: change ONLY orchestrator/report.ts, tests/ts/report.test.ts and their snapshots.

The report should be clear, useful, honest about what went wrong and fun to read. It is read on a phone, with coffee. It must be good without any model.

formatMorningReport, built only from the task store and the run's events (extend NightRecord where you need more):
1. Headline: one line with done, failed, carried and hours, e.g. `Good morning! 3 done, 1 failed, 1 carried over, in 6h09m.` A night with no finished task says so plainly.
2. Done: per task the repo, what was asked in plain words, the PR link and the SonarQube result (passed, failed, or not checked and why). Never call a task good when its gate did not pass.
3. What went wrong: per failed or carried task the real reason from the record in plain words, then the next step for the owner (`/retry <n>`, fix the task text, check the PR, nothing: it runs again tonight). Known reasons get a clear sentence: Claude connection dropped, timeout, no changes made, secret found on an added line, protected file, gate failed, usage limit. An unknown reason is quoted, shortened, not guessed. If nothing went wrong, one line says so.
4. The night: start, circuit breaker pauses, kills and restarts, retries, finish, each with its time. Longest quiet stretch if it is over 30 minutes. At most 6 lines.
5. Needs you today: PRs to review, tasks to retry, questions waiting. Leave the section out when it is empty.
6. A closing line with a light night-shift touch. Choose it by what happened (a clean night, a rough night, a quiet night, a night with a restart), from a small fixed list, the same for the same record. No puns on failure, no more than one emoji.

- Every number, time, name and link comes from the record. Leave out what the record does not have.
- Task titles and reasons are text from outside: keep each on one line and shortened.
- Keep it under 3500 characters. With many tasks, shorten the Done list first (`and 4 more: /review`), never the failures.
- Keep the buttons and commands (/approve, /review, /ask, /report) working.
- With a model, the Reporter agent may reword the headline and the closing line only. The existing check that it adds no number or link stays, and a failed check uses the plain text.

Tests: a clean night, a mixed night, everything failed, nothing queued, a night with a pause and a restart, each known reason and an unknown one, 25 tasks stay under the limit with all failures shown, a missing PR or gate, and a model that invents a number.

Run only `npx vitest run tests/ts/report.test.ts --maxWorkers=1`, fix failures, and end with a 5-line summary. Print the report of the mixed night in the summary. Do not run git commit or git push. Do not read or print .env.
