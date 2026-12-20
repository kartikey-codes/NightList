# Instructions for coding agents working on NightList

- NightList: a Telegram to-do list by day, an Omega crew working through it overnight across
  several GitHub repos, with Tirion making every code change and SonarQube gating every PR.
- Split: TypeScript in `orchestrator/` only for Omega (workflow, agents, supervisor, Telegram
  gateway). Everything else is Python in `nightlist/`, called as subprocesses that print JSON.
- Omega packages are `@future-agi/omega-*` (never `@omega/*` from npm). Use the omega-docs MCP
  server or `~/omega-ref/docs/public-docs` for real APIs; don't guess them.
- Every feature comes with tests. Keep the SonarQube quality gate green on main: coverage on
  new code at least 80%, no new bugs, vulnerabilities or code smells above minor.
- Never commit secrets. Config comes from `.env` (see `.env.example`).
- Logs: timestamped lines in `runs/`. State writes go to a temp file, then rename.
- Never push to main of a target repo, never force-push, never merge without a passing gate.
