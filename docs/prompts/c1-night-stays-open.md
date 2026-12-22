# Keep the night open when work runs out

Date: 22 Dec 2026 (commit 22fe518)

**Request:** the run ended as soon as the tasks ran out. It must stay open for at least 6 hours.

**Change**
- A night with a stop time waits when there is nothing to do, and looks again for new Telegram tasks and SonarQube findings until MIN_NIGHT_HOURS (default 6).
- A daytime `/run` and a resume still end when the work does.

**Files:** orchestrator/night.ts, tests/ts/night.test.ts, tests/ts/main.test.ts
