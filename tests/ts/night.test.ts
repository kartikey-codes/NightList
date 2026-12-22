import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Crash, formatQueue, gatekeeperStep, intake, planner, prBody, reporter, taskLine } from "../../orchestrator/agents.ts";
import { newNightState, nightFinishLine, runNight } from "../../orchestrator/night.ts";
import { SonarIssue, stepReached } from "../../orchestrator/types.ts";
import { makeCrew, makeFakeSonar, task } from "./helpers.ts";

async function seed(crew: ReturnType<typeof makeCrew>, ...ids: string[]) {
  await crew.deps.store.add(ids.map((id) => task(id)));
}

describe("a normal night", () => {
  it("works every task through Builder and Gatekeeper and reports", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11", "bb22");
    const state = newNightState();
    const result = await runNight(crew.deps, { minNightHours: 0, state });

    expect(result.order).toEqual(["aa11", "bb22"]);
    const tasks = await crew.deps.store.list();
    expect(tasks.map((t) => t.status)).toEqual(["done", "done"]);
    expect(tasks[0]).toMatchObject({ step: "pr_opened", branch: "nightlist/aa11", base: "main", attempts: 1 });
    expect(tasks[0].pr_url).toBe("https://github.com/me/app/pull/1");
    expect(crew.tirion.calls()).toHaveLength(2);
    expect(crew.git.commits[0]).toBe("nightlist(aa11): do aa11");

    // Tirion was called the way the brief says, with the task file and a minimal env.
    const call = crew.tirion.calls()[0];
    expect(call).toContain("--session-id nl-aa11 --resume-existing --format result-json --prompt-permission-mode allow-and-record");
    expect(call).toContain(`--cd ${join(crew.dir, "worktrees", "aa11")} --timeout 60`);
    expect(crew.tirion.lastEnv()).not.toMatch(/TELEGRAM|GITHUB_TOKEN|SONAR/);
    const saved = JSON.parse(readFileSync(join(crew.runsDir, "tasks", "aa11", "tirion.json"), "utf8"));
    expect(saved[0].result.final_text).toBe("Added a README");
    expect(readFileSync(join(crew.runsDir, "tasks", "aa11", "task.md"), "utf8")).toContain("Never run git commit");

    // Telegram: start, one message per task, the report.
    expect(crew.notices[0]).toContain("Night run started: 2 task(s)");
    expect(crew.notices.filter((n) => n.startsWith("\u2705"))).toHaveLength(2);
    expect(crew.notices.at(-1)).toContain("2 done, 0 failed");
    expect(result.report).toBe(crew.notices.at(-1));

    // Log: timestamped lines with agent and task id, JSON events beside them.
    const log = crew.logText();
    expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:]+Z \[planner\] task=- planned 2 task\(s\)/m);
    expect(log).toMatch(/\[builder\] task=aa11 running tirion/);
    expect(log).toMatch(/\[gatekeeper\] task=bb22 opened draft PR/);
    expect(log).toMatch(/\[workflow\] task=- step.finished execute/);
    expect(existsSync(join(crew.runsDir, "events.jsonl"))).toBe(true);
    expect(state).toMatchObject({ running: false, finished: 2, total: 2, current: null });
  });

  it("does nothing when the queue is empty", async () => {
    const crew = makeCrew();
    const result = await runNight(crew.deps, { minNightHours: 0 });
    expect(result.order).toEqual([]);
    expect(result.report).toContain("Nothing queued");
  });

  it("running again after a finished night repeats nothing", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    await runNight(crew.deps, { minNightHours: 0 });
    await runNight(crew.restart(), { minNightHours: 0,  minNightHours: 0 });
    expect(crew.tirion.calls()).toHaveLength(1);
    expect(crew.git.published).toEqual(["aa11"]);
  });
});

describe("pull the plug", () => {
  it("a crash after the PR step: restart opens no second PR and does not re-run Tirion", async () => {
    const crew = makeCrew({
      afterStep: (_id, step) => {
        if (step === "pr_opened") throw new Crash("kill -9 right after the PR was opened");
      },
    });
    await seed(crew, "aa11", "bb22");
    await expect(runNight(crew.deps, { minNightHours: 0 })).rejects.toBeInstanceOf(Crash);

    const midway = await crew.deps.store.get("aa11");
    expect(midway).toMatchObject({ status: "pr_opened", step: "pr_opened" });
    expect(midway?.pr_url).toBeTruthy();
    expect(crew.git.published).toEqual(["aa11"]);
    expect(crew.tirion.calls()).toHaveLength(1);

    // A new process over the same files.
    const state = newNightState();
    await runNight(crew.restart(), { minNightHours: 0,  resume: true, state });

    expect(crew.git.published).toEqual(["aa11", "bb22"]); // aa11 not published again
    expect(crew.git.worktrees).toEqual(["app:aa11", "app:bb22"]);
    expect(crew.tirion.calls()).toHaveLength(2); // one per task, none repeated
    expect((await crew.deps.store.list()).map((t) => t.status)).toEqual(["done", "done"]);
    expect(crew.logText()).toContain("picked up again at task 1 of 2, step pr_opened");
    expect(crew.notices.filter((n) => n.includes("aa11")).length).toBeGreaterThan(0);
  });

  it("a crash between Tirion and the commit resumes at the commit", async () => {
    const crew = makeCrew({
      afterStep: (_id, step) => {
        if (step === "tirion") throw new Crash("killed after tirion");
      },
    });
    await seed(crew, "aa11");
    await expect(runNight(crew.deps, { minNightHours: 0 })).rejects.toBeInstanceOf(Crash);
    expect(crew.git.commits).toHaveLength(0);

    await runNight(crew.restart(), { minNightHours: 0,  minNightHours: 0 });
    expect(crew.tirion.calls()).toHaveLength(1);
    expect(crew.git.worktrees).toHaveLength(1);
    expect(crew.git.commits).toHaveLength(1);
    expect(crew.logText()).toContain("picked up again at task 1 of 1, step tirion");
    expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
  });

  it("a crash right after the worktree resumes at Tirion", async () => {
    const crew = makeCrew({
      afterStep: (_id, step) => {
        if (step === "worktree") throw new Crash("killed early");
      },
    });
    await seed(crew, "aa11");
    await expect(runNight(crew.deps, { minNightHours: 0 })).rejects.toBeInstanceOf(Crash);
    await runNight(crew.restart(), { minNightHours: 0,  minNightHours: 0 });
    expect(crew.git.worktrees).toHaveLength(1);
    expect(crew.tirion.calls()).toHaveLength(1);
    expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
  });
});

describe("things going wrong", () => {
  it("a Tirion failure marks the task failed with the reason and moves on", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11", "bb22");
    crew.tirion.setMode("fail");
    await runNight(crew.deps, { minNightHours: 0 });
    const [first, second] = await crew.deps.store.list();
    expect(first).toMatchObject({ status: "failed", step: "worktree" });
    expect(first.reason).toContain("the model gave up");
    expect(second.status).toBe("failed");
    expect(crew.notices.some((n) => n.startsWith("\u274c Failed: app: do aa11"))).toBe(true);
    expect(crew.git.published).toEqual([]);
  });

  it("exit 75 is retried, then carried over with the reason", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.tirion.setMode("retry");
    await runNight(crew.deps, { minNightHours: 0 });
    // Step 9e gave the Builder more tries: 2 tries in the original session (retries:1 in the test
    // crew), then 1 fresh session, then 1 fallback-profile attempt once that fresh session also drops.
    expect(crew.tirion.calls()).toHaveLength(4);
    const t = await crew.deps.store.get("aa11");
    expect(t).toMatchObject({ status: "carried", step: "worktree" });
    expect(t?.reason).toContain("tirion retryable");

    // Next night it picks the same task up, reusing its worktree.
    crew.tirion.setMode("ok");
    await runNight(crew.restart(), { minNightHours: 0,  minNightHours: 0 });
    expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
    expect(crew.git.worktrees).toHaveLength(1);
    expect((await crew.deps.store.get("aa11"))?.attempts).toBe(2);
  });

  it("exit 143 (timeout) carries the task over", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.tirion.setMode("timeout");
    await runNight(crew.deps, { minNightHours: 0 });
    expect((await crew.deps.store.get("aa11"))?.reason).toContain("tirion timeout");
    expect((await crew.deps.store.get("aa11"))?.status).toBe("carried");
  });

  it("output that is not JSON fails the task", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.tirion.setMode("garbage");
    await runNight(crew.deps, { minNightHours: 0 });
    expect((await crew.deps.store.get("aa11"))?.status).toBe("failed");
  });

  it("no changes means no PR", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.tirion.setMode("nochange");
    crew.git.ahead = 0;
    await runNight(crew.deps, { minNightHours: 0 });
    const t = await crew.deps.store.get("aa11");
    expect(t).toMatchObject({ status: "failed", step: "tirion" });
    expect(t?.reason).toContain("tirion made no changes: nothing needed doing");
    expect(crew.git.published).toEqual([]);
  });

  it("a GitHub error carries the task over without losing its build", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.git.failPublish = "gh: rate limited";
    await runNight(crew.deps, { minNightHours: 0 });
    const t = await crew.deps.store.get("aa11");
    expect(t).toMatchObject({ status: "carried", step: "built" });
    expect(t?.reason).toBe("error: gh: rate limited");

    crew.git.failPublish = undefined;
    await runNight(crew.restart(), { minNightHours: 0,  minNightHours: 0 });
    expect(crew.tirion.calls()).toHaveLength(1);
    expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
  });

  it("a Telegram failure does not stop the night", async () => {
    const crew = makeCrew({
      notify: async () => {
        throw new Error("telegram is down");
      },
    });
    await seed(crew, "aa11");
    await runNight(crew.deps, { minNightHours: 0 });
    expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
    expect(crew.logText()).toContain("could not send Telegram message: telegram is down");
  });

  it("at the stop time no new task starts and the rest carry over", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11", "bb22");
    await runNight(crew.deps, { minNightHours: 0,  shouldStop: () => true });
    const tasks = await crew.deps.store.list();
    expect(tasks.map((t) => t.status)).toEqual(["carried", "carried"]);
    expect(tasks[0].reason).toContain("the night ended");
    expect(crew.tirion.calls()).toEqual([]);
  });

  it("a task that was in flight still finishes after the stop time", async () => {
    const crew = makeCrew({
      afterStep: (_id, step) => {
        if (step === "worktree") throw new Crash("killed");
      },
    });
    await seed(crew, "aa11", "bb22");
    await expect(runNight(crew.deps, { minNightHours: 0 })).rejects.toBeInstanceOf(Crash);
    await runNight(crew.restart(), { minNightHours: 0,  shouldStop: () => true });
    const [first, second] = await crew.deps.store.list();
    expect(first.status).toBe("done");
    expect(second.status).toBe("carried");
  });

  it("/run n: only the chosen task runs and the others stay queued", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11", "bb22");
    await runNight(crew.deps, { minNightHours: 0,  only: "bb22" });
    expect((await crew.deps.store.list()).map((t) => t.status)).toEqual(["queued", "done"]);
  });
});

describe("guardrails wired into the night", () => {
  it("reverts a protected file the Builder changed, and fails if nothing else was changed", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.git.changedFiles = async () => [".env", "src/app.ts"];
    const reverted: string[] = [];
    crew.git.revertFile = async (_wt, path) => {
      reverted.push(path);
    };
    await runNight(crew.deps, { minNightHours: 0 });
    expect(reverted).toEqual([".env"]);
    expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
    expect(crew.logText()).toContain("guardrail: reverted protected file .env");
  });

  it("fails the task when only protected files changed", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.git.changedFiles = async () => [".env"];
    crew.git.revertFile = async () => undefined;
    await runNight(crew.deps, { minNightHours: 0 });
    const t = await crew.deps.store.get("aa11");
    expect(t).toMatchObject({ status: "failed" });
    expect(t?.reason).toContain("guardrail");
  });

  it("fails the task when the diff is over MAX_DIFF_LINES", async () => {
    const previous = process.env.MAX_DIFF_LINES;
    process.env.MAX_DIFF_LINES = "10";
    try {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.git.diffStat = async () => ({ total: 900 });
      await runNight(crew.deps, { minNightHours: 0 });
      const t = await crew.deps.store.get("aa11");
      expect(t?.status).toBe("failed");
      expect(t?.reason).toContain("guardrail: diff too large");
    } finally {
      if (previous === undefined) delete process.env.MAX_DIFF_LINES;
      else process.env.MAX_DIFF_LINES = previous;
    }
  });

  it("allows large diffs by default when MAX_DIFF_LINES is unset", async () => {
    const previous = process.env.MAX_DIFF_LINES;
    delete process.env.MAX_DIFF_LINES;
    try {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.git.diffStat = async () => ({ total: 900 });
      await runNight(crew.deps, { minNightHours: 0 });
      const t = await crew.deps.store.get("aa11");
      expect(t?.status).toBe("done");
    } finally {
      if (previous === undefined) delete process.env.MAX_DIFF_LINES;
      else process.env.MAX_DIFF_LINES = previous;
    }
  });

  it("waits when work runs out, picks up a task sent meanwhile, and ends at MIN_NIGHT_HOURS", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    const start = Date.UTC(2026, 11, 21, 22, 0);
    let clock = start;
    let waits = 0;
    await runNight(crew.deps, {
      minNightHours: 6,
      idleWaitMs: 600_000,
      now: () => new Date(clock),
      shouldStop: () => false,
      pullSecurityWork: async () => null,
      sleep: async (ms) => {
        clock += ms;
        waits += 1;
        if (waits === 3) await seed(crew, "bb22");
      },
    });
    expect((await crew.deps.store.list()).map((t) => t.status)).toEqual(["done", "done"]);
    expect(clock - start).toBe(6 * 3_600_000);
    expect(crew.logText()).toContain("idle, nothing left to do");
  });

  it("stops waiting at the stop time, and does not wait at all without one", async () => {
    const start = Date.UTC(2026, 11, 21, 22, 0);
    let clock = start;
    const sleep = async (ms: number) => { clock += ms; };
    const options = { minNightHours: 6, idleWaitMs: 600_000, now: () => new Date(clock), sleep };
    await runNight(makeCrew().deps, options);
    expect(clock).toBe(start);
    await runNight(makeCrew().deps, { ...options, shouldStop: () => clock - start >= 3_600_000 });
    expect(clock - start).toBe(3_600_000);
  });

  it("runs a carried task once per night, not in a loop", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.tirion.setMode("retry");
    await runNight(crew.deps, { minNightHours: 1, idleWaitMs: 1 });
    // Same Builder retry budget as above: 2 in-session tries + 1 fresh session + 1 fallback attempt.
    expect(crew.tirion.calls()).toHaveLength(4);
    expect((await crew.deps.store.get("aa11"))?.status).toBe("carried");
  });

  it("blocks the PR when the secrets scan finds something, and continues when it is unavailable", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    crew.git.addedLines = async () => ({ "config.py": [[1, 10]] });
    crew.tirion.setSecretsMode("found");
    await runNight(crew.deps, { minNightHours: 0 });
    const t = await crew.deps.store.get("aa11");
    expect(t?.status).toBe("failed");
    expect(t?.reason).toContain("guardrail: secrets scan found");
    expect(crew.git.published).toEqual([]);

    const crew2 = makeCrew();
    await seed(crew2, "bb22");
    crew2.tirion.setSecretsMode("unavailable");
    await runNight(crew2.deps, { minNightHours: 0 });
    expect((await crew2.deps.store.get("bb22"))?.status).toBe("done");
    expect(crew2.logText()).toContain("guardrail: secrets scan unavailable");
  });

  it("refuses a repo not in the allow-list, matching exact names only", async () => {
    const crew = makeCrew({ allowedRepos: ["app-two"] });
    await seed(crew, "aa11");
    await runNight(crew.deps, { minNightHours: 0 });
    const t = await crew.deps.store.get("aa11");
    expect(t?.status).toBe("failed");
    expect(t?.reason).toContain("guardrail: repo not in repos.yaml or forks.yaml");
    expect(crew.git.worktrees).toEqual([]);
  });

  it("allows a repo added to forks.yaml after the crew was built on the next task", async () => {
    let allowed = ["app"];
    const crew = makeCrew({ allowedRepos: () => allowed });
    await seed(crew, "aa11");
    allowed = ["app", "fork-repo"];
    const task2 = { id: "bb22", repo: "fork-repo", title: "do bb22", status: "queued", attempts: 0 };
    await crew.deps.store.add([task2]);

    await runNight(crew.deps, { minNightHours: 0 });
    expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
    expect((await crew.deps.store.get("bb22"))?.status).toBe("done");
  });

  it("pauses after enough consecutive failures, then resets the count and carries on with the next task", async () => {
    const previousFailures = process.env.CIRCUIT_BREAKER_FAILURES;
    const previousPause = process.env.CIRCUIT_BREAKER_PAUSE_MIN;
    process.env.CIRCUIT_BREAKER_FAILURES = "2";
    process.env.CIRCUIT_BREAKER_PAUSE_MIN = "30";
    try {
      const crew = makeCrew();
      await seed(crew, "a1", "a2", "a3");
      crew.tirion.setMode("fail");
      let waits = 0;
      await runNight(crew.deps, {
        minNightHours: 0,
        idleWaitMs: 600_000,
        sleep: async (ms) => {
          waits += 1;
          if (waits === 3) crew.tirion.setMode("ok");
        },
      });
      const tasks = await crew.deps.store.list();
      expect(tasks.map((t) => t.status)).toEqual(["failed", "failed", "done"]);
      expect(crew.logText()).toContain("guardrail: circuit breaker: 2 failures in a row, pausing 30 min");
      expect(crew.logText()).toContain("circuit breaker: resuming after the pause");
      expect(crew.notices.some((n) => n === "\u26a0\ufe0f Circuit breaker: 2 failures in a row. Pausing 30 min, then carrying on.")).toBe(true);
    } finally {
      if (previousFailures === undefined) delete process.env.CIRCUIT_BREAKER_FAILURES;
      else process.env.CIRCUIT_BREAKER_FAILURES = previousFailures;
      if (previousPause === undefined) delete process.env.CIRCUIT_BREAKER_PAUSE_MIN;
      else process.env.CIRCUIT_BREAKER_PAUSE_MIN = previousPause;
    }
  });

  it("an invalid or negative CIRCUIT_BREAKER_PAUSE_MIN means 30, and 0 means no wait", async () => {
    const previousFailures = process.env.CIRCUIT_BREAKER_FAILURES;
    const previousPause = process.env.CIRCUIT_BREAKER_PAUSE_MIN;
    process.env.CIRCUIT_BREAKER_FAILURES = "1";
    process.env.CIRCUIT_BREAKER_PAUSE_MIN = "0";
    try {
      const crew = makeCrew();
      await seed(crew, "a1", "a2");
      crew.tirion.setMode("fail");
      let waits = 0;
      await runNight(crew.deps, { minNightHours: 0, sleep: async () => { waits += 1; } });
      expect(waits).toBe(0);
      expect(crew.logText()).toContain("pausing 0 min");
    } finally {
      if (previousFailures === undefined) delete process.env.CIRCUIT_BREAKER_FAILURES;
      else process.env.CIRCUIT_BREAKER_FAILURES = previousFailures;
      if (previousPause === undefined) delete process.env.CIRCUIT_BREAKER_PAUSE_MIN;
      else process.env.CIRCUIT_BREAKER_PAUSE_MIN = previousPause;
    }
  });

  it("stops waiting during the pause when the stop time arrives, and does not log resuming", async () => {
    const previousFailures = process.env.CIRCUIT_BREAKER_FAILURES;
    const previousPause = process.env.CIRCUIT_BREAKER_PAUSE_MIN;
    process.env.CIRCUIT_BREAKER_FAILURES = "1";
    process.env.CIRCUIT_BREAKER_PAUSE_MIN = "30";
    try {
      const crew = makeCrew();
      await seed(crew, "a1", "a2");
      crew.tirion.setMode("fail");
      let waits = 0;
      await runNight(crew.deps, {
        minNightHours: 0,
        idleWaitMs: 600_000,
        shouldStop: () => waits >= 1,
        sleep: async () => { waits += 1; },
      });
      expect(crew.logText()).not.toContain("circuit breaker: resuming after the pause");
      const tasks = await crew.deps.store.list();
      expect(tasks.map((t) => t.status)).toEqual(["failed", "carried"]);
      expect(tasks[1].reason).toContain("the night ended");
    } finally {
      if (previousFailures === undefined) delete process.env.CIRCUIT_BREAKER_FAILURES;
      else process.env.CIRCUIT_BREAKER_FAILURES = previousFailures;
      if (previousPause === undefined) delete process.env.CIRCUIT_BREAKER_PAUSE_MIN;
      else process.env.CIRCUIT_BREAKER_PAUSE_MIN = previousPause;
    }
  });

  it("forces the fallback profile once the usage cap is reached", async () => {
    const previous = process.env.NIGHT_MAX_TIRION_RUNS;
    process.env.NIGHT_MAX_TIRION_RUNS = "1";
    try {
      const crew = makeCrew();
      await seed(crew, "a1", "a2");
      await runNight(crew.deps, { minNightHours: 0 });
      expect(crew.logText()).toContain("guardrail: usage cap reached, forcing the fallback profile");
      expect((await crew.deps.store.list()).map((t) => t.status)).toEqual(["done", "done"]);
    } finally {
      if (previous === undefined) delete process.env.NIGHT_MAX_TIRION_RUNS;
      else process.env.NIGHT_MAX_TIRION_RUNS = previous;
    }
  });

  it("records the provider used in the builder log and on the task", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    await runNight(crew.deps, { minNightHours: 0 });
    expect((await crew.deps.store.get("aa11"))?.provider).toBe("claude-plan");
  });

  it("logs idle every 15 minutes instead of once an hour", async () => {
    const crew = makeCrew();
    const start = Date.UTC(2026, 11, 21, 22, 0);
    let clock = start;
    await runNight(crew.deps, {
      minNightHours: 1,
      idleWaitMs: 15 * 60_000,
      now: () => new Date(clock),
      shouldStop: () => false,
      sleep: async (ms) => { clock += ms; },
    });
    const idleLines = crew.logText().split("\n").filter((l) => l.includes("idle, nothing left to do"));
    expect(idleLines.length).toBeGreaterThanOrEqual(3);
    expect(idleLines.some((l) => l.includes("(15 min into the night)"))).toBe(true);
  });
});

describe("retrying a dropped connection tonight", () => {
  function withRetryLaterMin<T>(value: string, run: () => Promise<T>): Promise<T> {
    const previous = process.env.RETRY_LATER_MIN;
    process.env.RETRY_LATER_MIN = value;
    return run().finally(() => {
      if (previous === undefined) delete process.env.RETRY_LATER_MIN;
      else process.env.RETRY_LATER_MIN = previous;
    });
  }

  it("retries a task carried over by a dropped connection once the wait has passed, and reports it done", () =>
    withRetryLaterMin("30", async () => {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.tirion.setMode("retry");
      // Start the fake clock at the real current time: the store stamps updated_at with the real
      // clock, so a fixed past date would make now() - updated_at negative and the retry wait never pass.
      const start = Date.now();
      let clock = start;
      await runNight(crew.deps, {
        minNightHours: 0,
        idleWaitMs: 10 * 60_000,
        now: () => new Date(clock),
        shouldStop: () => false,
        sleep: async (ms) => {
          clock += ms;
          if (clock - start >= 30 * 60_000) crew.tirion.setMode("ok");
        },
      });
      expect((await crew.deps.store.get("aa11"))?.status).toBe("done");
      expect(crew.logText()).toContain("night: trying task aa11 again (attempt 2 tonight)");
    }));

  it("drops it back to carried if it fails again, and does not try a third time tonight", () =>
    withRetryLaterMin("30", async () => {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.tirion.setMode("retry");
      // Start the fake clock at the real current time: the store stamps updated_at with the real
      // clock, so a fixed past date would make now() - updated_at negative and the retry wait never pass.
      const start = Date.now();
      let clock = start;
      await runNight(crew.deps, {
        minNightHours: 0,
        idleWaitMs: 10 * 60_000,
        now: () => new Date(clock),
        shouldStop: () => clock - start >= 70 * 60_000,
        sleep: async (ms) => { clock += ms; },
      });
      const task1 = await crew.deps.store.get("aa11");
      expect(task1?.status).toBe("carried");
      expect(task1?.reason).toContain("tirion retryable");
      const lines = crew.logText().split("\n").filter((l) => l.includes("trying task aa11 again"));
      expect(lines.length).toBe(1);
    }));

  it("does not retry a task that failed for another reason", () =>
    withRetryLaterMin("30", async () => {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.tirion.setMode("fail");
      // Start the fake clock at the real current time: the store stamps updated_at with the real
      // clock, so a fixed past date would make now() - updated_at negative and the retry wait never pass.
      const start = Date.now();
      let clock = start;
      await runNight(crew.deps, {
        minNightHours: 0,
        idleWaitMs: 10 * 60_000,
        now: () => new Date(clock),
        shouldStop: () => clock - start >= 70 * 60_000,
        sleep: async (ms) => { clock += ms; },
      });
      expect((await crew.deps.store.get("aa11"))?.status).toBe("failed");
      expect(crew.logText()).not.toContain("trying task aa11 again");
    }));

  it("waits for RETRY_LATER_MIN before trying again", () =>
    withRetryLaterMin("30", async () => {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.tirion.setMode("retry");
      // Start the fake clock at the real current time: the store stamps updated_at with the real
      // clock, so a fixed past date would make now() - updated_at negative and the retry wait never pass.
      const start = Date.now();
      let clock = start;
      let slept = 0;
      await runNight(crew.deps, {
        minNightHours: 0,
        idleWaitMs: 10 * 60_000,
        now: () => new Date(clock),
        shouldStop: () => clock - start >= 20 * 60_000,
        sleep: async (ms) => {
          slept += 1;
          clock += ms;
        },
      });
      expect(slept).toBeGreaterThan(0);
      expect((await crew.deps.store.get("aa11"))?.status).toBe("carried");
      expect(crew.logText()).not.toContain("trying task aa11 again");
    }));

  it("does nothing once the stop time has passed", () =>
    withRetryLaterMin("30", async () => {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.tirion.setMode("retry");
      await runNight(crew.deps, { minNightHours: 0, shouldStop: () => true });
      expect((await crew.deps.store.get("aa11"))?.status).toBe("carried");
      expect(crew.logText()).not.toContain("trying task aa11 again");
    }));

  it("a restart does not give the task a second extra try the same night", () =>
    withRetryLaterMin("1", async () => {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.tirion.setMode("retry");
      // Start the fake clock at the real current time (the store stamps updated_at with the real
      // clock), but nudge it at least an hour past the most recent nightKeyFor boundary (12:00 UTC):
      // this test's whole run, including the restart, only advances the clock by a few minutes, so
      // staying >=1h clear of that boundary keeps both runs in the same night key whatever hour the
      // real day it is when this test runs.
      const real = Date.now();
      const boundary = new Date(real);
      boundary.setUTCHours(12, 0, 0, 0);
      if (boundary.getTime() > real) boundary.setUTCDate(boundary.getUTCDate() - 1);
      const start = Math.max(real, boundary.getTime() + 3_600_000);
      let clock = start;
      const now = () => new Date(clock);
      const sleep = async (ms: number) => { clock += ms; };
      const shouldStop = () => false;
      await runNight(crew.deps, { minNightHours: 0, idleWaitMs: 10 * 60_000, now, shouldStop, sleep });
      expect((await crew.deps.store.get("aa11"))?.status).toBe("carried");
      // restart: a fresh process, a fresh NightState, the same queue file
      await runNight(crew.deps, { resume: true, minNightHours: 0, idleWaitMs: 10 * 60_000, now, shouldStop, sleep });
      const lines = crew.logText().split("\n").filter((l) => l.includes("trying task aa11 again"));
      expect(lines.length).toBe(1);
    }));

  it("RETRY_LATER_MIN=0 turns retries off", () =>
    withRetryLaterMin("0", async () => {
      const crew = makeCrew();
      await seed(crew, "aa11");
      crew.tirion.setMode("retry");
      // Start the fake clock at the real current time: the store stamps updated_at with the real
      // clock, so a fixed past date would make now() - updated_at negative and the retry wait never pass.
      const start = Date.now();
      let clock = start;
      await runNight(crew.deps, {
        minNightHours: 0,
        idleWaitMs: 10 * 60_000,
        now: () => new Date(clock),
        shouldStop: () => clock - start >= 70 * 60_000,
        sleep: async (ms) => { clock += ms; },
      });
      expect((await crew.deps.store.get("aa11"))?.status).toBe("carried");
      expect(crew.logText()).not.toContain("trying task aa11 again");
    }));
});

describe("the last log line of a run", () => {
  it("builds the line from only this run's results", () => {
    const line = nightFinishLine(
      [{ status: "done" }, { status: "done" }, { status: "failed" }, { status: "carried" }],
      (6 * 60 + 9) * 60_000,
      "completed",
    );
    expect(line).toBe("Night shift finished, status=completed, 6h09m, 2 done, 1 failed, 1 carried");
  });

  it("adds the circuit breaker pause count", () => {
    const line = nightFinishLine([{ status: "done" }], 60_000, "completed", 1);
    expect(line).toContain("(circuit breaker paused it 1x)");
  });

  it("logs the line for a completed run", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    await runNight(crew.deps, { minNightHours: 0 });
    const lines = crew.logText().trim().split("\n");
    expect(lines.at(-1)).toMatch(/Night shift finished, status=completed, \d+h\d\dm, 1 done, 0 failed, 0 carried/);
  });

  it("logs status=failed and rethrows when the run ends with an error", async () => {
    const crew = makeCrew();
    const originalList = crew.deps.store.list.bind(crew.deps.store);
    let calls = 0;
    crew.deps.store.list = (async () => {
      calls += 1;
      if (calls > 1) throw new Error("boom");
      return originalList();
    }) as typeof crew.deps.store.list;
    await expect(runNight(crew.deps, { minNightHours: 0 })).rejects.toThrow("boom");
    const lines = crew.logText().trim().split("\n");
    expect(lines.at(-1)).toContain("status=failed");
  });

  it("writes no finish line when the run is killed (a Crash)", async () => {
    const crew = makeCrew({
      afterStep: (_id, step) => {
        if (step === "worktree") throw new Crash("killed");
      },
    });
    await seed(crew, "aa11");
    await expect(runNight(crew.deps, { minNightHours: 0 })).rejects.toBeInstanceOf(Crash);
    expect(crew.logText()).not.toContain("Night shift finished");
  });
});

describe("agents", () => {
  it("Intake adds tasks, ignores repeats and passes on unclear items", async () => {
    const crew = makeCrew({
      parse: async () => ({
        tasks: [task("aa11"), task("bb22")],
        unclear: [{ text: "zzz: x", reason: "unknown repo 'zzz'" }],
      }),
    });
    const first = await intake(crew.deps, "tonight: ...");
    expect(first).toMatchObject({ added: ["aa11", "bb22"], duplicates: [] });
    expect(first.unclear).toHaveLength(1);
    const again = await intake(crew.deps, "tonight: ...");
    expect(again).toMatchObject({ added: [], duplicates: ["aa11", "bb22"] });
    expect(crew.logText()).toContain("[intake] task=- unclear: zzz: x");
  });

  it("Intake with only unclear items adds nothing", async () => {
    const crew = makeCrew({ parse: async () => ({ tasks: [], unclear: [{ text: "x", reason: "r" }] }) });
    expect((await intake(crew.deps, "tonight: x")).added).toEqual([]);
  });

  it("Planner orders in-flight, then queued, then carried (FIFO inside each)", async () => {
    const crew = makeCrew();
    await seed(crew, "q1", "c1", "r1", "q2", "d1");
    await crew.deps.store.mark("c1", { status: "carried" });
    await crew.deps.store.mark("r1", { status: "running" });
    await crew.deps.store.mark("d1", { status: "done" });
    expect((await planner(crew.deps)).map((t) => t.id)).toEqual(["r1", "q1", "q2", "c1"]);
    expect((await planner(crew.deps, "q2")).map((t) => t.id)).toEqual(["q2"]);
    expect(await planner(crew.deps, "d1")).toEqual([]);
  });

  it("formats the queue and the report", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11", "bb22", "cc33");
    await crew.deps.store.mark("aa11", { status: "done", prUrl: "https://pr/1" });
    await crew.deps.store.mark("bb22", { status: "failed", reason: "boom" });
    const tasks = await crew.deps.store.list();
    expect(formatQueue([])).toBe("The queue is empty.");
    expect(formatQueue(tasks)).toContain("1. \u2705 app: do aa11 [aa11] https://pr/1");
    expect(formatQueue(tasks)).toContain("2. \u274c app: do bb22 [bb22] (boom)");
    expect(formatQueue(tasks)).toContain("3. \u23f3 app: do cc33 [cc33]\n".trim());
    expect(taskLine({ ...tasks[2], status: "running" })).toContain("(running)");
    const text = reporter(tasks, new Date("2026-12-21T06:00:00Z"));
    expect(text.split("\n")[0]).toBe("NightList report 2026-12-21: 1 done, 1 failed, 0 carried, 1 waiting");
    expect(reporter([], new Date())).toContain("Nothing queued.");
  });

  it("builds a PR body from the task", () => {
    const body = prBody({ ...task("aa11"), status: "built", step: "built", attempts: 1, summary: "Added a README" });
    expect(body).toContain("Task `aa11`");
    expect(body).toContain("Tirion's summary:** Added a README");
    expect(prBody({ ...task("aa11"), status: "built", step: "built", attempts: 1 })).not.toContain("summary");
  });

  it("knows which steps are finished", () => {
    expect(stepReached(null, "worktree")).toBe(false);
    expect(stepReached("tirion", "worktree")).toBe(true);
    expect(stepReached("worktree", "tirion")).toBe(false);
  });
});

describe("Gatekeeper", () => {
  it("skips if no project", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    let t = (await crew.deps.store.list())[0];
    t.step = "pr_opened";
    t.worktree = mkdtempSync(join(tmpdir(), "nl-wt-"));
    t = await crew.deps.store.mark(t.id, t);
    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(true);
    expect(result.task.gate).toBe("no SonarQube project");
    expect(result.task.status).toBe("done");
  });

  it("passes when gate OK", async () => {
    const crew = makeCrew();
    crew.deps.sonarProjectKeys = { "app": "app-key" };
    crew.deps.sonar = makeFakeSonar(["OK"]);
    await seed(crew, "aa11");
    let t = (await crew.deps.store.list())[0];
    t.step = "pr_opened";
    t.worktree = mkdtempSync(join(tmpdir(), "nl-wt-"));
    t = await crew.deps.store.mark(t.id, t);
    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(true);
    expect(result.task.gate).toBe("passed");
    expect(result.task.status).toBe("done");
  });

  it("fails then fixed in round 1", async () => {
    const sleptMs: number[] = [];
    const crew = makeCrew();
    crew.deps.builder.sleep = async (ms) => { sleptMs.push(ms); };
    crew.deps.sonarProjectKeys = { "app": "app-key" };
    crew.deps.sonar = makeFakeSonar(
      ["ERROR", "OK"], 
      [{ rule: "R1", severity: "MAJOR", file: "f", message: "m" } as SonarIssue]
    );
    await seed(crew, "aa11");
    let t = (await crew.deps.store.list())[0];
    t.step = "pr_opened";
    t.worktree = mkdtempSync(join(tmpdir(), "nl-wt-"));
    t = await crew.deps.store.mark(t.id, t);
    
    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(true);
    expect(result.task.gate).toBe("passed");
    expect(result.task.status).toBe("done");
    
    expect(crew.git.commits).toContain("nightlist(aa11): sonar fix round 1");
    expect(crew.tirion.calls().some(c => c.includes("--resume-existing"))).toBe(true);
    expect(sleptMs).toContain(180_000);
    expect(crew.notices.some((n) => n.includes("app: do aa11 - gate failed"))).toBe(true);
  });

  it("fails twice and gets marked failed", async () => {
    const crew = makeCrew();
    crew.deps.sonarProjectKeys = { "app": "app-key" };
    crew.deps.sonar = makeFakeSonar(
      ["ERROR", "ERROR", "ERROR"], 
      [{ rule: "R1", severity: "MAJOR", file: "f", message: "m" } as SonarIssue]
    );
    await seed(crew, "aa11");
    let t = (await crew.deps.store.list())[0];
    t.step = "pr_opened";
    t.worktree = mkdtempSync(join(tmpdir(), "nl-wt-"));
    t = await crew.deps.store.mark(t.id, t);
    
    process.env.SONAR_FIX_ROUNDS = "2";
    process.env.SONAR_GATE_POLL_SECONDS = "0"; 
    process.env.SONAR_GATE_WAIT_SECONDS = "0"; 

    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(false);
    expect(result.task.status).toBe("failed");
    expect(result.task.reason).toContain("quality gate failed after 2 fix rounds: R1");
  });

  it("pending timeout marks done with 'not analysed in time'", async () => {
    const crew = makeCrew();
    crew.deps.sonarProjectKeys = { "app": "app-key" };
    crew.deps.sonar = makeFakeSonar(["PENDING", "PENDING", "PENDING"]);
    await seed(crew, "aa11");
    let t = (await crew.deps.store.list())[0];
    t.step = "pr_opened";
    t.worktree = mkdtempSync(join(tmpdir(), "nl-wt-"));
    t = await crew.deps.store.mark(t.id, t);
    
    process.env.SONAR_GATE_POLL_SECONDS = "1"; 
    process.env.SONAR_GATE_WAIT_SECONDS = "2";
    crew.deps.builder.sleep = async () => {};

    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(true);
    expect(result.task.status).toBe("done");
    expect(result.task.gate).toBe("not analysed in time");
  });

  it("restart during gate_waiting resumes polling without reopening the PR", async () => {
    const crew = makeCrew();
    crew.deps.sonarProjectKeys = { "app": "app-key" };
    crew.deps.sonar = makeFakeSonar(["OK"]);
    await seed(crew, "aa11");
    let t = (await crew.deps.store.list())[0];
    t.step = "gate_waiting";
    t.pr_url = "https://pr/1";
    t = await crew.deps.store.mark(t.id, t);
    
    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(true);
    expect(result.task.status).toBe("done");
    expect(result.task.gate).toBe("passed");
    
    expect(crew.git.published).toEqual([]);
  });

  it("opens the PR anyway when the secrets scan only warns of a scan problem", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    const worktree = mkdtempSync(join(tmpdir(), "nl-wt-"));
    const t = await crew.deps.store.mark("aa11", { worktree });
    crew.git.addedLines = async () => ({ "config.py": [[1, 10]] });
    crew.tirion.setSecretsMode("problem");

    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(true);
    expect(result.task.step).toBe("pr_opened");
    expect(crew.git.published).toEqual(["aa11"]);
    expect(crew.logText()).toContain("guardrail: secrets scan warning:");
  });

  it("fails the task and never opens the PR when a finding sits on an added line", async () => {
    const crew = makeCrew();
    await seed(crew, "aa11");
    const worktree = mkdtempSync(join(tmpdir(), "nl-wt-"));
    const t = await crew.deps.store.mark("aa11", { worktree });
    crew.git.addedLines = async () => ({ "config.py": [[1, 5]] });
    crew.tirion.setSecretsMode("found");

    const result = await gatekeeperStep(crew.deps, t);
    expect(result.ok).toBe(false);
    expect(result.task.status).toBe("failed");
    expect(result.task.reason).toContain("guardrail: secrets scan found");
    expect(crew.git.published).toEqual([]);
  });
});
