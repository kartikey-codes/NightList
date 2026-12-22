Two tests fail since `pathguard` refuses a repos file outside the project folder ("resolves outside ..."):

- tests/ts/telegram.test.ts, "queues a tonight list with the real parser, reports duplicates and unclear items" (temp folder `nightlist-repos-`, about line 27)
- tests/ts/intake_agent.test.ts, "falls back to rule-based parser and logs when the LLM model is unavailable or throws" (temp folder `nightlist-fallback-test-`, about line 149)

The guard is right, the tests are not. Fix them the way tests/ts/main.test.ts does it: the repos file goes in its own unique folder under `data/` (git-ignored), and that folder is removed after the test. Change ONLY these two test files. Do not weaken any assertion or the guard. Edit files directly with your edit tools.

Run only `npx vitest run tests/ts/telegram.test.ts tests/ts/intake_agent.test.ts --maxWorkers=1` and check that `data/` holds no leftover folder. Do not run git commit or git push. Do not read or print .env.
