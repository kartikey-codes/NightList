# Telegram tasks for the 22 Dec day run

Date: 22 Dec 2026

The message for the bot, which hands each task to Tirion:

```
tonight:
1. NightList: Fix SonarQube issue pythonsecurity:S8707 (path traversal from a command line argument) in nightlist/forks.py, in load_forks_file and save_forks_file. Resolve the path and refuse anything outside the project folder. Add tests.
2. NightList: Fix SonarQube issue pythonsecurity:S8707 (path traversal from a command line argument) in nightlist/repos.py, in load_repos. Resolve the path and refuse anything outside the project folder. Add tests.
3. NightList: Fix SonarQube issue pythonsecurity:S8707 (path traversal from a command line argument) in nightlist/config.py, in load_settings. Resolve the path and refuse anything outside the project folder. Add tests.
```

Results: runs/events.jsonl and the pull requests.
