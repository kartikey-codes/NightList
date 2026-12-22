# Task 5d831836

Repo: FTPdemo
Title: Fix php:S5332 in ftpupload/upload.php:12

## What to do

Using ftp_connect() is insecure. Use ftp_ssl_connect() instead

Rule: php:S5332
Location: ftpupload/upload.php:12

This came from a SonarQube finding: php:S5332 at ftpupload/upload.php:12.
Message: Using ftp_connect() is insecure. Use ftp_ssl_connect() instead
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
