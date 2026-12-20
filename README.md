# NightList

**Text your to-do list to a Telegram bot during the day. Wake up to pull requests.**

NightList is a night crew of AI agents. During the day you send it a list of small jobs for any
of your repos. Overnight, an [Omega](https://github.com/future-agi/omega) crew works through the
list with [Tirion](https://tirioncode.com) making every code change, fixes open SonarQube security
issues in all your repos by default, and only marks work ready when the SonarQube quality gate
passes. Anything unfinished carries over to the next night, with the reason. In the morning you
get a Telegram summary and a full report.

Built for the WeMakeDevs **Night Shift** hackathon (17 to 23 Dec 2026).

> Status: under construction.

## Proof

| What | Where |
| --- | --- |
| SonarQube Cloud project (quality gate on main) | TODO link |
| 6+ hour unattended run log | TODO `runs/...` |
| Pull-the-plug test | TODO |
| Sample morning report | TODO |
| Demo video (3 min) | TODO |

## How it works

TODO (see docs/ARCHITECTURE.md)

## Run it

Needs Node 22.18+, Python 3.10+, `git`, the `gh` CLI and `tirion` on your PATH.

```bash
npm install
python3 -m venv .venv && . .venv/bin/activate && pip install -e ".[dev]"
cp .env.example .env          # fill in TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID, GITHUB_TOKEN, ...
cp repos.example.yaml repos.yaml

npm run bot      # Telegram bot, always on; starts the night at NIGHT_START, stops new work at NIGHT_STOP_NEW_WORK
npm run night    # run the night workflow now, once
npm run resume   # continue from the saved checkpoints after a crash
```

Talk to the bot (only `TELEGRAM_ALLOWED_USER_ID` is answered):

- `tonight:` then `1. repo-name: what to do` ... queues tasks; unknown repos are asked about
- `/queue` tasks and status, `/status` what is running now, `/run [n]` start now (all, or task n), `/report` summary so far

Logs are in `runs/` (`night-<date>.log`, `events.jsonl`, `tasks/<id>/tirion.json`) and are committed. State is in `data/state/`.

## Tools used

- **Tirion** (Sonar): the main tool used to build this project, and the crew's Builder.
- **Omega** (Future AGI): runs the crew.
- **SonarQube Cloud**: quality gate on this repo and on every change the crew makes.
- Other AI tools: Claude (planning, research and the initial repo setup).

## License

MIT
