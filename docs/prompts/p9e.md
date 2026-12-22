Step 9e of NightList: make the Builder survive dropped Claude replies and permission questions. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts). Other sessions are changing the other files at the same time: change ONLY orchestrator/builder.ts and tests/ts/builder.test.ts.

What happened in the 22 Dec night run: 5 Tirion attempts ended with "Claude Code stopped before it answered" (a reply that ends early, exit 75 or an error marked retryable), which used up the 2 resumes and carried the task over. Two more tasks failed because Tirion asked for a permission and `--prompt-permission-mode fail-on-ask` ends the whole run.

1. Dropped replies: up to 4 tries in the same session (`--resume-existing`, continue prompt, as today), waiting 30 s, 60 s and 120 s between them. If all of them drop, start ONE fresh session (`nl-<task id>-r2`) with the full task prompt plus one sentence: files may already be partly changed, check `git status` first and finish the work. If that drops too, return "retryable" as today, so the task is carried. A fallback profile still comes after that when one is configured. The existing options for retries, delay and sleep keep working for tests.
2. The result line and the saved tirion.json say how many tries and whether a fresh session was used, so the log and the morning report can count it. Keep the existing "after N resume" wording, since the report reads it.
3. Permissions: use `--prompt-permission-mode allow-and-record` in every Tirion call instead of fail-on-ask. Ordinary requests are allowed once and recorded; network requests are still refused because we never pass --allow-network. Do not change the sandbox. Never add --allow-network.
4. A timeout or a normal failure is not a dropped reply: no extra tries for those.

Tests with the fake exec: drops then success in the same session, all drops then success in the fresh session, everything drops, the waits, no extra tries for a timeout or a normal failure, and the permission flag with no --allow-network in every call.

Run only `npx vitest run tests/ts/builder.test.ts --maxWorkers=2`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
