Follow-up to step 9a. Edit files directly with your edit tools (no helper patch scripts). Same files as before.

1. Only a finding on an added line blocks a task. When the scan itself has a problem (a file it could not check, omitted findings, fewer files selected than asked for, an incomplete result, output that is not JSON with a non-zero exit), do not block: runSecretsScan returns blocked=false with a `warning` text, and gatekeeperStep logs `guardrail: secrets scan warning: <text>` and carries on. The protected-file check stays as it is. Update the tests: each of these cases gives a warning and no block, and a finding on an added line still blocks even when the same result also has one of these problems.
2. If step 9a is not finished, finish it first.

Run only `npx vitest run tests/ts/guardrails.test.ts --maxWorkers=2` and `.venv/bin/python -m pytest -q`, fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
