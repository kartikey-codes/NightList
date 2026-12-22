Step 9d of NightList: `npm run pull-the-plug`, a demo judges can run with no accounts and no tokens. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts). Other sessions are changing the existing files at the same time: create new files, and in existing files change only the "scripts" part of package.json.

`npm run pull-the-plug` (orchestrator/demo.ts):
1. Makes a temp folder with a small local git repo "demo-app" and 3 short tasks from demo/tonight.txt.
2. Runs the real night run (runNight, the task store, the real log) with fake GitHub, SonarQube and Tirion, like the fakes in tests/ts/helpers.ts. The fake Tirion makes a small real edit and takes about 2 seconds per task. Telegram messages print with a "[telegram]" prefix.
3. The crew runs in a CHILD process. While task 2 is in Tirion, the parent kills it with SIGKILL, prints "pulling the plug", waits a second and starts a new child that resumes.
4. Then it checks the files on disk, prints each check, and exits 1 if one fails: task 1 was not run again, there is one PR per done task and no duplicate, the log has "picked up again at task", and every task ended.
5. Ends with the report and the path of the log. State clearly in the output that GitHub, SonarQube and Tirion are fakes here and that the kill and resume are real.
Flags: --keep keeps the temp folder. It finishes in under 30 seconds on Linux and macOS with Node 22, Python 3.10 and git.

Coverage on new code must be at least 80%, and code that only runs in a child process is not counted. Keep the child entry point tiny and put the logic in exported functions that the tests call in the same process. One more test runs the whole demo and expects exit 0.

Run `npx vitest run tests/ts/demo.test.ts --maxWorkers=2` and `npm run pull-the-plug`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
