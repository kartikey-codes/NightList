# NightList architecture (target)

Day:   Telegram list  ->  Intake agent  ->  task queue (+ GitHub issues labelled `tonight`)
Night: Planner  ->  [Builder (Tirion, worktree per task)  ->  Gatekeeper (tests, secrets scan,
       PR, SonarQube gate)] x N  ->  carry-over  ->  Reporter
       Security lane: open SonarQube vulnerabilities and hotspots in every registered repo
       become tasks every night.
Morning: Telegram summary (+ Approve buttons) and runs/reports/<date>.html

Every step is an Omega workflow checkpoint, so a killed run resumes where it stopped and
never opens a PR twice.
