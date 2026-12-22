Step 9c of NightList: fix the open SonarQube vulnerabilities on main. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts). Other sessions are changing nightlist/github.py and orchestrator/ at the same time: change ONLY nightlist/forks.py, nightlist/repos.py, nightlist/config.py, one new small module if you want a shared helper, and their tests in tests/python/.

The findings, all rule pythonsecurity:S8707 "Path Traversal via faulty LLM-supplied CLI arguments":
- nightlist/forks.py, load_forks_file (read_text) and save_forks_file (os.replace)
- nightlist/repos.py, load_repos (read_text)
- nightlist/config.py, load_settings (read_text of env_file)

In each, a path from the command line reaches the file system unchecked. nightlist/github.py `_within_worktree` shows the pattern that already fixed the same rule: resolve the path, compare it with an allowed base folder, raise the module's own error when it is outside.
- The allowed base is the folder the command runs in (the project folder). Resolve symlinks before comparing. Do the check in the function that opens the file, just before it is used, so the analyser can see it.
- Existing callers and tests pass absolute paths in temp folders. Keep the default strict, and give the functions a keyword argument for another base folder that Python callers and tests can set. The command line must not be able to change it.
- Normal use must not change: repos.yaml, forks.yaml and .env in the project folder, by relative or absolute path. A missing file behaves as before.

Tests for each function: a normal path works, `../x`, an absolute path outside, and a symlink that leads outside are refused, and nothing is written outside.

Run `.venv/bin/python -m pytest -q`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
