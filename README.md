# NightList

**Text your list. Wake up to pull requests.**

NightList is a night crew of AI agents. During the day you text it plain to-dos for any of your
repos, like "fix the contact form validation" or "check for vulnerabilities and fix them". Overnight,
an [Omega](https://github.com/future-agi/omega) crew works through the list, with
[Tirion](https://tirioncode.com) making every code change and the SonarQube quality gate deciding
what counts as done. In the morning you get a Telegram report: what shipped, what failed and why.

Built for the WeMakeDevs **Night Shift** hackathon (17 to 23 Dec 2026).

## Proof

| What | Where |
| --- | --- |
| Demo video (2:58) | [Watch on YouTube](https://www.youtube.com/watch?v=vP-SFpGncpo) |
| SonarQube Cloud project, quality gate passing on main | [kartikey-codes_NightList](https://sonarcloud.io/project/overview?id=kartikey-codes_NightList) |
| 6-hour unattended run log | [runs/night-2026-12-22.log](runs/night-2026-12-22.log): untouched from 19:18 to 01:19 IST; see the line `Night shift finished, status=completed, 6h00m` |
| Pull-the-plug, for real | A Windows update restarted the laptop mid-task at 18:59 IST. After NightList was started again, the log shows `picked up again at task 1 of 3, step worktree`, and no task or PR was repeated |
| Pull-the-plug, for judges | `npm run pull-the-plug`: kills the crew mid-task, restarts it and checks that finished work isn't run again (4 checks, about 30 s, no accounts needed) |
| Every run, task and Tirion result | [runs/](runs/): `night-<date>.log`, `events.jsonl`, `tasks/<id>/tirion.json` |
| Sample morning report (23 Dec, sent by itself at 02:00 IST) | [docs/morning-report-2026-12-23.md](docs/morning-report-2026-12-23.md) |
| Every prompt given to Tirion | [docs/prompts/](docs/prompts/) |

## How you use it (Telegram)

Text the bot a list. Only your Telegram user id is answered.

```text
tonight:
1. portfolio: fix the contact form validation
2. college-eateries: add form validation to login and signup pages
3. scan-sum: fix the most serious SonarQube findings
```

| Command | What it does |
| --- | --- |
| any plain message | queued as tasks; an unknown repo gets a question back |
| `/queue` | the tasks and their status |
| `/status` | what is running right now |
| `/run [n]` | start now (all tasks, or task n) |
| `/retry <id>` | try a failed task again from its last step |
| `/report` | the morning report, on demand |
| `/review`, `/approve`, `/ask` | list the night's PRs, mark the ones that passed the gate as ready for review, ask about the night |

With an empty list, the crew finds work itself: open SonarQube findings in your repos, up to 12 a night.

## How it works

```text
Day:     Telegram  ->  Intake (Gemini, rule-based fallback)  ->  task queue
Night:   Planner  ->  for each task:
           Builder: git worktree + SonarQube findings for that file
           Tirion:  makes the change and runs the repo's tests, offline, in the worktree
           Gatekeeper: secrets scan, draft PR, waits for the SonarQube gate;
                       failed findings go back to Tirion, up to 2 rounds
         ->  carry-over  ->  Reporter
Morning: Telegram report: done, failed (with the reason), carried over, timeline
```

- **Omega** runs the workflow, the agents and the Telegram gateway.
- **Tirion** writes every code change, offline in its own git worktree, so a bad change never touches your checkout.
- **SonarQube Cloud** checks every PR. The crew only opens draft PRs and never pushes to main: you review and merge.
- NightList saves a checkpoint after every step (worktree, Tirion, built, PR opened), so a killed run continues where it stopped.

More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Results

Measured from NightList's own logs ([runs/events.jsonl](runs/events.jsonl)), SonarQube Cloud and GitHub.
These are our own measurements, not an outside evaluation.

**All runs, 20 to 23 Dec 2026: 35 tasks across 18 repos.**

| | |
| --- | --- |
| Finished | 23 (draft PR opened) |
| Draft PRs | 25, and no task opened two |
| Failed, with the reason in the log | 10 |
| Carried over | 2 |
| SonarQube gate | 18 of the 20 PRs it checked passed; the 2 others were stopped and marked failed |
| Tirion's own cost estimate | **$0.26 median per finished PR** ($0.05 to $0.94). The 23 finished tasks cost about $7.20 together; failed attempts used about $7.70 more, about $15 in all. All of it was covered by the Claude subscription, so nothing was paid on top. Summed per session from `runs/tasks/*/tirion.json`; Tirion only, not the Gemini calls Intake and Reporter make, and a few early runs saved no cost, so the real total is slightly higher |

**The official night, 22 to 23 Dec:** 14 finished, 2 failed, 2 carried over. The 6 untouched hours ran from
19:18 to 01:19 IST. The crew was idle from 19:57 to midnight because it had used its 12 self-picked tasks
for the day, and that's in the log too.

### What it did with each task

PRs were opened as drafts in my own repos; I marked the ones that passed as ready the next morning. Merging is always done by a person. "SonarQube" means the gate result on that PR.

| Night | Repo | Task | Result |
| --- | --- | --- | --- |
| 1 | RAG_Chatbot | add a README, a .env.example and pin versions | [PR 1](https://github.com/kartikey-codes/RAG_Chatbot/pull/1) (repo not on SonarQube) |
| 1 | OCR_NEW | add a /health endpoint, a pytest smoke test and a README | [PR 1](https://github.com/kartikey-codes/OCR_NEW/pull/1) (repo not on SonarQube) |
| 1 | CloudFlareAutoConnectorTool | replace print with logging, add a --dry-run flag | [PR 1](https://github.com/kartikey-codes/CloudFlareAutoConnectorTool/pull/1) (repo not on SonarQube) |
| 1 | LMS-Platform | add a GitHub Actions workflow: npm ci, lint, build | [PR 1](https://github.com/kartikey-codes/LMS-Platform/pull/1) (repo not on SonarQube) |
| 1 | Ethereum-Deposit-Tracker | move hardcoded RPC URLs and keys to env vars | [PR 1](https://github.com/kartikey-codes/Ethereum-Deposit-Tracker/pull/1) (repo not on SonarQube) |
| 2 | humanize (fork) | fix upstream issue #582, ordinal() for negative numbers | failed: Tirion stopped early; the project's test package was missing on the laptop |
| 2 | NightList | check why the quality gate fails on main and fix it | failed: Tirion made no change it could verify |
| 2 | NightList | finish the fork lane | failed: gate failed after 2 fix rounds ([PR 1](https://github.com/kartikey-codes/NightList/pull/1)) |
| 2 | NightList | add a "find" command to forks.py | [PR 2](https://github.com/kartikey-codes/NightList/pull/2), SonarQube passed |
| 2 | MedTalkAI | check for vulnerabilities and hardcoded secrets | failed: secrets scan stopped it (a false alarm, fixed the next day) |
| 2 | portfolio | check for vulnerabilities and fix them | [PR 1](https://github.com/kartikey-codes/portfolio/pull/1), SonarQube passed |
| 2 | college-eateries | check for vulnerabilities and fix them | [PR 1](https://github.com/kartikey-codes/college-eateries/pull/1), SonarQube passed |
| 2 | projectdisplay | check for bugs and vulnerable dependencies | failed: secrets scan stopped it (false alarm) |
| 2 | NightList | SonarQube finding pythonsecurity:S8707 in github.py | [PR 3](https://github.com/kartikey-codes/NightList/pull/3), SonarQube passed |
| 2 | cardel | SonarQube finding Web:S5725 in index.html | failed: Tirion asked for a permission in non-interactive mode |
| 2 | college-eateries | SonarQube finding Web:S5725 in eaterylogin.html | [PR 2](https://github.com/kartikey-codes/college-eateries/pull/2), SonarQube passed |
| 2 | FTPdemo | SonarQube finding php:S5332 in download.php | failed: secrets scan stopped it (false alarm) |
| 2 | Insurace-provider-Merged | SonarQube finding docker:S2612 in Dockerfile | failed: secrets scan stopped it (false alarm) |
| 2 | lottery-ship | SonarQube finding Web:S5725 in index.html | failed: Tirion asked for a permission in non-interactive mode |
| 3 | portfolio | fix contact form validation | [PR 3](https://github.com/kartikey-codes/portfolio/pull/3), SonarQube passed |
| 3 | college-eateries | add form validation to login and signup pages | failed: gate still found one input without a label after 2 fix rounds ([PR 3](https://github.com/kartikey-codes/college-eateries/pull/3)) |
| 3 | scan-sum | fix the most serious SonarQube findings | [PR 1](https://github.com/kartikey-codes/scan-sum/pull/1), SonarQube passed |
| 3 | MFCWEB | fix the most serious SonarQube findings | [PR 1](https://github.com/kartikey-codes/MFCWEB/pull/1), SonarQube passed |
| 3 | DEMOPORTFOLIO | fix the most serious SonarQube findings | [PR 1](https://github.com/kartikey-codes/DEMOPORTFOLIO/pull/1), SonarQube passed |
| 3 | MedTalkAI | SonarQube finding jssecurity:S8475 in Login.jsx | [PR 1](https://github.com/kartikey-codes/MedTalkAI/pull/1), SonarQube passed |
| 3 | MFCWEB | SonarQube finding Web:S5725 in alumniboard.html | [PR 2](https://github.com/kartikey-codes/MFCWEB/pull/2), SonarQube passed |
| 3 | portfolio | SonarQube finding Web:S5725 in about.html | [PR 2](https://github.com/kartikey-codes/portfolio/pull/2), SonarQube passed |
| 3 | NightList | SonarQube finding pythonsecurity:S8707 in forks.py | [PR 4](https://github.com/kartikey-codes/NightList/pull/4), SonarQube passed |
| 3 | college-eateries | SonarQube finding Web:S5725 in eaterysignup.html | [PR 4](https://github.com/kartikey-codes/college-eateries/pull/4), SonarQube passed |
| 3 | FTPdemo | SonarQube finding php:S5332 in upload.php | [PR 53](https://github.com/kartikey-codes/FTPdemo/pull/53), SonarQube passed |
| 3 | Insurace-provider-Merged | SonarQube finding docker:S6471 in Dockerfile | [PR 1](https://github.com/kartikey-codes/Insurace-provider-Merged/pull/1), SonarQube passed |
| 3 | MFCWEB | SonarQube finding Web:S5725 in alumniboard.html | [PR 3](https://github.com/kartikey-codes/MFCWEB/pull/3), SonarQube passed |
| 3 | portfolio | SonarQube finding Web:S5725 in blog.html | [PR 4](https://github.com/kartikey-codes/portfolio/pull/4), SonarQube passed |
| 3 | NightList | SonarQube finding typescript:S4036 in demo.ts (2 tasks) | carried over: a NightList bug stopped the commit when node_modules was already ignored (fixed since, in d4347bc) |

Rows marked "SonarQube finding" were picked by the crew itself; the others were texted by me.
Night 1 = 20 to 21 Dec, night 2 = 21 to 22 Dec, night 3 = 22 to 23 Dec (the official 6-hour run). The log uses UTC.

### Known limits

- Many tasks are small (one finding, one file). The proof is the SonarQube gate; the repo's tests are run by Tirion itself, and
  there is no separate test written for each fix.
- 5 PRs from the first night went to repos without a SonarQube project, so they had no gate.
- 6 failures on 21 Dec were our own bugs (secrets-scan false alarms, a permission prompt in non-interactive mode). They are fixed now.
- A failed task needs `/retry`; only carried-over tasks continue by themselves.
- NightList doesn't restart itself after a reboot. You start it again, and it continues from its checkpoints.
- Omega's agents run on a Gemini key. Tirion runs on the Claude plan.

## Run it

Needs Node 22.18+, Python 3.10+, `git`, the `gh` CLI and `tirion` on your PATH.

```bash
npm install
python3 -m venv .venv && . .venv/bin/activate && pip install -e ".[dev]"
cp .env.example .env          # fill in TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID, GITHUB_TOKEN, ...
cp repos.example.yaml repos.yaml

npm run bot              # Telegram bot, always on; starts the night at NIGHT_START, stops new work at NIGHT_STOP_NEW_WORK
npm run night            # run the night workflow now, once
npm run resume           # continue from the saved checkpoints after a crash
npm run pull-the-plug    # offline crash-and-resume demo, no accounts needed
```

Logs are in `runs/` and are committed. State is in `data/state/`.

## How this was built

- **Tirion** (Sonar) wrote the code: every prompt it was given is in [docs/prompts/](docs/prompts/), word for word,
  with a status table in [docs/prompts/README.md](docs/prompts/README.md). Tirion is also the crew's Builder.
- **Omega** (Future AGI) runs the crew and the Telegram bot.
- **SonarQube Cloud** gates this repo and every PR the crew opens.
- **Claude Code** : research, planning, formatting the Tirion prompts and reviewing.
- **Gemini API**: runs the Intake and Reporter agents inside Omega, and ran Tirion for some build steps on 21 Dec.

## License

MIT
