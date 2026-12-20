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

TODO

## Tools used

- **Tirion** (Sonar): the main tool used to build this project, and the crew's Builder.
- **Omega** (Future AGI): runs the crew.
- **SonarQube Cloud**: quality gate on this repo and on every change the crew makes.
- Other AI tools: Claude (planning, research and the initial repo setup).

## License

MIT
