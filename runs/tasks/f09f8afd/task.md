# Task f09f8afd

Repo: NightList
Title: add a "find" command to nightlist/forks.py that lists small, active open-source…

## What to do

add a "find" command to nightlist/forks.py that lists small, active open-source repos and their open bug issues that have no linked PR yet, best ones first, with tests. It must only read from GitHub, never fork or post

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
