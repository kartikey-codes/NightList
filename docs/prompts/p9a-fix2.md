Follow-up 2 to step 9a, after review. Edit files directly with your edit tools (no helper patch scripts).

1. `added_lines` in nightlist/github.py reads the path from the `diff --git a/... b/...` line, and that goes wrong. A file named `x b/y.py` is reported as `y.py`. For a path that git puts in quotes (it contains a double quote, a tab or a backslash) the line does not match, so its line ranges are added to the previous file. Fix both: take the list of changed files from a NUL-separated git output (`-z`), and make sure ranges can never be added to the wrong file. Add a real-git test with a folder named `x b` and a file name that contains a double quote.
2. `runSecretsScan` in orchestrator/guardrails.ts scans only the first 200 files and says nothing about the rest. Scan all of them in batches of 200 and combine the results. Test with 201 files and a finding in the last one.
3. The warning for output that is not JSON copies a raw line of the scanner's output into the log, which is public. Use a fixed text with the exit code instead: `scan output was not readable (exit 1)`.
4. Add a test for the gatekeeper step: a scan problem logs `guardrail: secrets scan warning: ...` and the PR is still opened; a secret on an added line fails the task and no PR is opened.

Run only `npx vitest run tests/ts/guardrails.test.ts --maxWorkers=2` plus the file that holds the gatekeeper test, and `.venv/bin/python -m pytest -q tests/python/test_github_real_git.py`. Fix failures, and end with a 5-line summary. Do not run git commit or git push. Do not read or print .env.
