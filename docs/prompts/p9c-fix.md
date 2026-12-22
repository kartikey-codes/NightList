Follow-up to step 9c, after review. Edit files directly with your edit tools (no helper patch scripts). Change ONLY tests/ts/main.test.ts.

The new path check in nightlist/pathguard.py refuses a repos.yaml outside the project folder. `setup()` in tests/ts/main.test.ts writes repos.yaml to a temp folder outside the project, so the test "the bot: queues a list from Telegram, shows the queue and runs a task on /run" fails. The check is right; the test must change. Make `setup()` put only repos.yaml in a unique temporary folder inside the project folder, under `data/` (ignored by git), and remove that folder after each test. Everything else stays in the temp folder.

Run `npx vitest run tests/ts/main.test.ts --maxWorkers=1`, fix failures, check that `git status` shows no leftover files, and end with a 3-line summary. Do not run git commit or git push. Do not read or print .env.
