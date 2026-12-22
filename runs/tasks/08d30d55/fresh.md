# Task 08d30d55

Repo: MFCWEB
Title: Fix the most serious SonarQube findings

## What to do

Address and resolve the highest severity SonarQube issues identified in the repository.

## What SonarQube reports

Tirion is offline and cannot query SonarQube; these are the current findings on the main branch:

- css:S9424 (BLOCKER) Alumnistyle.css:6789 — Unknown value ""Poppins"" for property "font-style"
- css:S9424 (BLOCKER) Alumnistyle.css:6799 — Unknown value ""Poppins"" for property "font-style"
- css:S9424 (BLOCKER) Alumnistyle.css:6811 — Unknown value ""Poppins"" for property "font-style"
- css:S9424 (BLOCKER) style.css:6789 — Unknown value ""Poppins"" for property "font-style"
- css:S9424 (BLOCKER) style.css:6799 — Unknown value ""Poppins"" for property "font-style"
- css:S9424 (BLOCKER) style.css:6811 — Unknown value ""Poppins"" for property "font-style"
- css:S9424 (BLOCKER) Alumnistyle.css:247 — Unknown value "none" for property "speak"
- css:S4654 (BLOCKER) Alumnistyle.css:384 — Unknown property "font-smoothing"
- css:S4654 (BLOCKER) Alumnistyle.css:1421 — Unknown property "tap-highlight-color"
- css:S4654 (BLOCKER) Alumnistyle.css:1455 — Unknown property "tap-highlight-color"

## How to work

- First read README, AGENTS.md / CONTRIBUTING.md if present, and look at how similar code in
  this repo is written; follow its conventions (language, style, test framework, layout).
- Make the smallest focused change that does the task: no drive-by refactors, no new
  dependencies unless the task needs one.
- Add or update tests next to the existing ones and run the repo's own test command. If the
  repo has no tests, say so in your summary.
- Never touch secrets, .env files, keys or CI secrets.
- Never run git commit, git push or open a pull request: the night crew does that.

## End with

A short summary: what you changed, which files, how you tested it, and anything left for a
human.

Files may already be partly changed, so check `git status` first and finish the work.
