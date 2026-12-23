# Morning report, 23 Dec 2026

Sent by NightList on Telegram at 02:00 IST, by itself, after the official night run (times are IST).

![The whole morning report in Telegram, sent at 02:00 AM](images/morning-report-telegram.png)

The same report as text:

```text
Good morning! 14 done, 2 failed, 2 carried over, in 6h59m.

Done:
- NightList: add a "find" command to nightlist/forks.py that lists small, active open-source… https://github.com/kartikey-codes/NightList/pull/2 — SonarQube passed
- MedTalkAI: Fix jssecurity:S8475 in src/screens/Login.jsx:31 https://github.com/kartikey-codes/MedTalkAI/pull/1 — SonarQube passed
- portfolio: Fix contact form validation https://github.com/kartikey-codes/portfolio/pull/3 — SonarQube passed
- scan-sum: Fix the most serious SonarQube findings https://github.com/kartikey-codes/scan-sum/pull/1 — SonarQube passed
- MFCWEB: Fix the most serious SonarQube findings https://github.com/kartikey-codes/MFCWEB/pull/1 — SonarQube passed
- DEMOPORTFOLIO: Fix the most serious SonarQube findings https://github.com/kartikey-codes/DEMOPORTFOLIO/pull/1 — SonarQube passed
- and 8 more: /review

What went wrong:
- humanize: fix upstream issue #582: ordinal() gives the wrong suffix f… — "tirion failed: tirion exited with 1: warning: stopped early because the model d…" (/retry 95ebe938)
- college-eateries: Add form validation to login and signup pages — the SonarQube quality gate failed (check the PR)
- NightList: Fix typescript:S4036 in orchestrator/demo.ts:109 — "error: python github exited with code 1: git add -A -- failed (1): The followin…" (nothing: it runs again tonight)
- NightList: Fix typescript:S4036 in orchestrator/demo.ts:110 — "error: python github exited with code 1: git add -A -- failed (1): The followin…" (nothing: it runs again tonight)
- the crew was killed and restarted 2 times, picking up from the last checkpoint
- Claude dropped the connection 3 times; the crew picked up where it was

The night:
- 18:20 — started
- 18:46 — Claude reconnected after 2 resumes
- 19:16 — the crew was killed and restarted from the last checkpoint
- 19:18 — the crew was killed and restarted from the last checkpoint
- 00:27 — Claude reconnected after 1 resume
- 01:19 — finished

Needs you today:
- 15 PRs open tonight: 14 passed SonarQube, 1 did not: /review
- 2 tasks to retry: /retry 95ebe938, /retry 87045c03

Numbers: 18 tasks, 19 Tirion runs, 3 resumes, 0 fallbacks, 2 crashes, 14 PRs waiting for review.

Have a productive day ahead ☕

/approve marks the passed PRs ready, /review lists them, /ask <question> asks about the night.
```

The 19:16 restart was a real crash: Windows Update restarted the laptop at 18:59. The 19:18 restart was planned,
to load a new stop time. The `node_modules` error in the two NightList tasks was a NightList bug, fixed since in d4347bc.
