# Task a6df9955

Repo: DEMOPORTFOLIO
Title: Fix the most serious SonarQube findings

## What to do

Address and resolve the highest severity SonarQube issues identified in the repository.

## What SonarQube reports

Tirion is offline and cannot query SonarQube; these are the current findings on the main branch:

- css:S9424 (BLOCKER) src/index.css:47 — Unknown value ""#00cea8"" for property "background"
- css:S4651 (CRITICAL) src/index.css:24 — Nonstandard direction
- css:S4651 (CRITICAL) src/index.css:54 — Nonstandard direction
- css:S4651 (CRITICAL) src/index.css:70 — Nonstandard direction
- css:S4651 (CRITICAL) src/index.css:87 — Nonstandard direction
- css:S4651 (CRITICAL) src/index.css:103 — Nonstandard direction
- javascript:S2137 (MAJOR) src/components/Map.jsx:9 — Do not use "Map" to declare a variable - use another name.
- javascript:S6848 (MAJOR) src/components/Works.jsx:37 — Avoid non-native interactive elements. If using native HTML is not possible, add an appropriate role and support for tabbing, mouse, keyboard, and touch inputs to an interactive content element.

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
