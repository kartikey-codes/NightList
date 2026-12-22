Step 9f of NightList: give Tirion the SonarQube details it cannot look up. Read AGENTS.md first. Edit files directly with your edit tools (no helper patch scripts).

Tirion runs without internet and without the Sonar token. In the 22 Dec night run the task "check why the SonarQube gate fails and fix it" ended with no changes, because the brief had no findings in it.

1. nightlist/sonar.py: a read-only CLI command that returns the open findings of a project's main branch (rule, severity, file, line, message, first 10, vulnerabilities and bugs first) and the failed gate conditions with actual value and threshold. Reuse what `gate` and `backlog` already do.
2. In builderStep (orchestrator/agents.ts), when a user task's text mentions sonar, sonarqube, quality gate, vulnerability, hotspot, code smell or coverage, and the repo has a Sonar project key, fetch them once and pass them to renderTaskMd. The brief gets a section "## What SonarQube reports" with one line per finding, and a line saying Tirion is offline and these are the current findings.
3. If the lookup fails, log one line and run the task without the section. Never put a token in the brief or the log.
4. Security-lane tasks already carry rule, file and line. Add the message there too if it is missing.

Tests: the CLI with a fake HTTP client, the word match (and that an ordinary task makes no Sonar call), the brief section, a failed lookup.

Run only the related test files with `npx vitest run <files> --maxWorkers=2` and `.venv/bin/python -m pytest -q`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
