# Task 20a5359d

Repo: NightList
Title: Fix typescript:S4036 in orchestrator/demo.ts:109

## What to do

Make sure the "PATH" variable only contains fixed, unwriteable directories.

Rule: typescript:S4036
Location: orchestrator/demo.ts:109

This came from a SonarQube finding: typescript:S4036 at orchestrator/demo.ts:109.
Message: Make sure the "PATH" variable only contains fixed, unwriteable directories.
Fix that finding the way the rule's description recommends; don't touch unrelated code.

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
