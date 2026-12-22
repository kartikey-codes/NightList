Fix the SonarQube findings in orchestrator/demo.ts and make the pull-the-plug test reliable. Keep the demo's behaviour the same.

1. 14 findings, same rule: the demo runs `git` (and possibly other commands) by name, relying on PATH. Resolve the command once to a fixed absolute path (for example by checking /usr/bin/git and /usr/local/bin/git) and use that everywhere in demo.ts, or pass a minimal fixed PATH in the child process env. Do not call commands through a shell.
2. 1 critical finding: the demo prints the whole log file to the console. Print only the lines the demo needs (the task start, checkpoint, kill and "picked up again" lines), each one trimmed and with control characters removed, instead of dumping the file.
3. The pull-the-plug test failed once on GitHub Actions because the process was killed before task 2 had started. Replace any fixed sleep with waiting for the "task 2 started" log line (with a generous timeout), then kill.

4. Bug in the night crew: when Tirion installs packages in a task worktree, a node_modules folder appears. NightList then runs a git command to leave it out, and git exits with an error because node_modules is already ignored. NightList treats that as a failure, so a good fix is never committed. Find where the crew adds or excludes paths before committing, and make an already-ignored path a no-op instead of a failure. Add a test for it.

Run the TypeScript tests and the demo (npm test, npm run pull-the-plug) and make sure both pass. Summarise what you changed.
