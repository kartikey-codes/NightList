Two small changes to the guardrails. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts).

1. Diff size cap is off by default: MAX_DIFF_LINES unset, empty or 0 means no cap. Only a positive number turns it on. Update orchestrator/agents.ts, the GUARDRAILS entry in orchestrator/guardrails.ts ("off unless MAX_DIFF_LINES is set"), .env.example, and the tests (no cap by default; cap applies when set).
2. The repo allow-list must see forks created during the night. CrewDeps.allowedRepos becomes a function `allowedRepos: () => string[]` that main.ts builds from `loadAllowedRepos(config.reposFile)` and reads fresh each time (repos.yaml + forks.yaml), so a fork that nightlist/forks.py adds to forks.yaml mid-night is allowed for its tasks without a restart. Update the tests and add one: a repo added to forks.yaml after the crew was built is allowed on the next task.

Run `npm test` and `. .venv/bin/activate && pytest -q`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
