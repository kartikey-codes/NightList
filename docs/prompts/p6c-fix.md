Review of the schedule work (orchestrator/scheduler.ts, night.ts, main.ts). Fix these. Edit files directly with your edit tools (no helper patch scripts). Never run git commit, git stash, git reset, git checkout or git push.

1. Bug: orchestrator/main.ts calls `dateKey(...)` but never imports it. Import it from scheduler.ts.
2. Bug: morningReportTick sends as soon as the clock is past MORNING_REPORT_AT, so starting the bot at 21:00 sends a "morning report" in the evening. Send only when (a) a night has run since the last report (the scheduler's last_night key is newer than the last report key) and (b) the time is between MORNING_REPORT_AT and 3 hours after it. A bot restarted at 10:30 still sends once if the report was missed; at 21:00 it never sends. Tests for both, and for "sent exactly once".
3. The idle loop in night.ts must not keep re-running the same tasks: after the first pass, only tasks with status "queued" (new work, such as pulled security tasks) are run again. Carried and failed tasks wait for the next night or /retry. Test that a carried task runs once per night, not in a loop.
4. pullSecurityWork in main.ts builds a vague "Security review" task with no id. Remove that generic task: until the security lane is wired to SonarQube findings (next step), pullSecurityWork returns null. Keep the hook, the rotation helper (pickSecurityLaneRepo) and SECURITY_LANE_MAX_TASKS.
5. Also do the two small guardrail changes in /home/kartikey/nightlist-prompts/p4c.md (diff cap off by default; allowed repos read fresh for every task). Read that file.

Run `npm test` and `. .venv/bin/activate && pytest -q`, fix failures, end with a 5-line summary. Do not read or print .env.

Also these Gatekeeper fixes (orchestrator/agents.ts gateWaitStep):
6. After a fix round is pushed, the next gate poll can still return the OLD ERROR result (from the analysis of the previous commit) and burn round 2 at once. After pushing a fix, wait SONAR_REANALYSIS_WAIT_SECONDS (default 180) before polling again. Test it with the fake sleep.
7. Telegram messages from the Gatekeeper must say which task they are about: "repo: title - gate passed" etc. Do not send a separate Telegram message for "gate passed" or "no SonarQube project"; instead include the gate result in the one done message runTask already sends (e.g. "done, gate passed"). Failure and fix-round messages still go out, with the repo and title.
