# Task bb8075a8

Repo: NightList
Title: Fix pythonsecurity:S8707 in nightlist/github.py:165

## What to do

Path Traversal via faulty LLM-supplied CLI arguments in GitHub.revert_file()

Rule: pythonsecurity:S8707
Location: nightlist/github.py:165

This came from a SonarQube finding: pythonsecurity:S8707 at nightlist/github.py:165.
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
