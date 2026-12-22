Step 9h of NightList: open a PR on the original project only after the owner approves it, using Omega's durable approval. Read AGENTS.md first, then ~/omega-ref/examples/cookbook/13-durable-approval-inbox and 35-human-approved-release-workflow; use the real API from there, do not invent one. Edit files directly with your edit tools (no helper patch scripts).

1. When a PR inside a fork has a passing gate, create one pending approval that is saved on disk: fork, branch, original repo, title. The morning report gets a "Waiting for you" section that lists them with a short id.
2. Telegram: `/upstream` lists them, `/upstream <id> yes` approves, `/upstream <id> no` rejects. Only the allowed user can do this (the gateway already checks it).
3. After "yes", and only then: check again that the gate still passes, then `gh pr create --repo <original> --head <owner>:<branch>` as a draft. The text says it was prepared with NightList and Tirion and reviewed by the owner. Approving twice opens one PR.
4. A restart keeps pending approvals. Nothing in the night run can approve.

Tests, with Omega's test tools from @future-agi/omega-core/testing where they fit: no approval means no upstream call, yes opens exactly one PR, no opens none, twice opens one, a gate that turned red refuses, a restart keeps it, another user is ignored.

Run only the related test files with `npx vitest run <files> --maxWorkers=2` and `.venv/bin/python -m pytest -q`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
