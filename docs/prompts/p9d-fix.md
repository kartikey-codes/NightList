Follow-up to step 9d, after review. Edit files directly with your edit tools (no helper patch scripts). Change ONLY orchestrator/demo.ts, tests/ts/demo.test.ts, demo/ and the "scripts" part of package.json.

1. "task 1 was not run again" reads runs/tasks/demo-1/tirion.json, but a second run overwrites that file, so the check can never fail. Count the calls with `--session-id nl-demo-1` in the fake Tirion's calls.log instead: exactly 1. Task 2 must have 2 calls (the killed one and the resumed one); check and print that too.
2. The demo passes when every task failed. Require all 3 tasks to be done, with exactly 3 PRs, one per task.
3. When task 2 never reaches Tirion, print the reason and exit 1. Do not kill at a random moment.
4. The path of the log is printed and then the folder is deleted. Without --keep, print the run log itself (all lines) and no path. With --keep, print the path.
5. Print the morning report the run produced before the checks.
6. GitOps gets a new method `addedLines(worktree, base)` that returns a map of file to line ranges. Add it to the fake here and return {}.
7. Tests: change the files on disk so that each check fails once (task 1 called twice, a failed task, a duplicate PR, no "picked up again" line), next to the full run that exits 0.

Run `npx vitest run tests/ts/demo.test.ts --maxWorkers=2` and `npm run pull-the-plug`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
