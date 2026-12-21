import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseTime, repoRoot } from "../../orchestrator/config.ts";
import { PyNightMemory, currentNightKey, dateKey, nextStop, schedulerTick, startScheduler } from "../../orchestrator/scheduler.ts";
import type { NightMemory, SchedulerDeps } from "../../orchestrator/scheduler.ts";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute, 0);
const start = { hours: 22, minutes: 0 };
const stop = { hours: 6, minutes: 0 };

describe("night windows", () => {
  it("names a night for the date it started on", () => {
    expect(currentNightKey(at(21, 22, 0), start, stop)).toBe("2026-12-21");
    expect(currentNightKey(at(21, 23, 59), start, stop)).toBe("2026-12-21");
    expect(currentNightKey(at(22, 3, 30), start, stop)).toBe("2026-12-21");
    expect(currentNightKey(at(22, 5, 59), start, stop)).toBe("2026-12-21");
    expect(currentNightKey(at(22, 6, 0), start, stop)).toBeNull();
    expect(currentNightKey(at(22, 12, 0), start, stop)).toBeNull();
    expect(currentNightKey(at(21, 21, 59), start, stop)).toBeNull();
  });

  it("handles a window inside one day", () => {
    const early = { hours: 1, minutes: 0 };
    const late = { hours: 5, minutes: 0 };
    expect(currentNightKey(at(21, 3, 0), early, late)).toBe("2026-12-21");
    expect(currentNightKey(at(21, 6, 0), early, late)).toBeNull();
    expect(currentNightKey(at(21, 0, 30), early, late)).toBeNull();
  });

  it("finds the next stop time after now", () => {
    expect(nextStop(at(21, 23, 0), stop)).toEqual(at(22, 6, 0));
    expect(nextStop(at(22, 3, 0), stop)).toEqual(at(22, 6, 0));
    expect(nextStop(at(22, 6, 0), stop)).toEqual(at(23, 6, 0));
    expect(dateKey(at(5, 1))).toBe("2026-12-05");
  });
});

function deps(overrides: Partial<SchedulerDeps> = {}) {
  const launches: Array<{ deadline: Date; key: string }> = [];
  let remembered: string | null = null;
  const memory: NightMemory = { get: async () => remembered, set: async (key) => void (remembered = key) };
  const all: SchedulerDeps = {
    now: () => at(21, 22, 5),
    start,
    stop,
    memory,
    pending: async () => 2,
    isRunning: () => false,
    launch: (deadline, key) => void launches.push({ deadline, key }),
    ...overrides,
  };
  return { all, launches, remembered: () => remembered };
}

describe("schedulerTick", () => {
  it("starts the night once, with the stop time as its deadline", async () => {
    const d = deps();
    expect(await schedulerTick(d.all)).toBe("started");
    expect(d.launches).toEqual([{ deadline: at(22, 6, 0), key: "2026-12-21" }]);
    expect(d.remembered()).toBe("2026-12-21");
    expect(await schedulerTick(d.all)).toBe("already-ran");
    expect(d.launches).toHaveLength(1);
  });

  it("does nothing in the daytime, while busy, or with an empty queue", async () => {
    expect(await schedulerTick(deps({ now: () => at(21, 12, 0) }).all)).toBe("daytime");
    expect(await schedulerTick(deps({ isRunning: () => true }).all)).toBe("busy");
    const empty = deps({ pending: async () => 0 });
    expect(await schedulerTick(empty.all)).toBe("nothing-queued");
    expect(empty.remembered()).toBeNull(); // a list sent later tonight still runs
  });

  it("startScheduler ticks now and on the interval, and reports errors", async () => {
    const d = deps();
    const errors: unknown[] = [];
    const handle = startScheduler({ ...d.all, pending: async () => { throw new Error("queue unreadable"); } }, (e) => errors.push(e), 10);
    await new Promise((resolve) => setTimeout(resolve, 60));
    handle.stop();
    expect(errors.length).toBeGreaterThanOrEqual(2);
    const ok = deps();
    const second = startScheduler(ok.all, () => undefined, 10);
    await new Promise((resolve) => setTimeout(resolve, 40));
    second.stop();
    expect(ok.launches).toHaveLength(1);
  });
});

describe("PyNightMemory", () => {
  it("remembers the last night in a state file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightlist-sched-"));
    const memory = new PyNightMemory(join(dir, "state", "scheduler.json"));
    expect(await memory.get()).toBeNull();
    await memory.set("2026-12-21");
    expect(await memory.get()).toBe("2026-12-21");
    expect(await new PyNightMemory(join(dir, "state", "scheduler.json")).get()).toBe("2026-12-21");
  });
});

describe("config", () => {
  const bot = { TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_ALLOWED_USER_ID: "42" };

  it("has defaults and reads overrides", () => {
    const defaults = loadConfig(bot, true, "/nl");
    expect(defaults).toMatchObject({
      root: "/nl",
      botToken: "tok",
      allowedUserId: "42",
      nightStart: { hours: 22, minutes: 0 },
      nightStop: { hours: 6, minutes: 0 },
      timeoutSeconds: 1200,
      runsDir: "/nl/runs",
      dataDir: "/nl/data",
      reposFile: "/nl/repos.yaml",
    });
    const custom = loadConfig({ ...bot, NIGHT_START: "23:30", NIGHT_STOP_NEW_WORK: "5:15", TIRION_TASK_TIMEOUT_SECONDS: "60", RUNS_DIR: "r", DATA_DIR: "/abs/d", REPOS_FILE: "x.yaml" }, true, "/nl");
    expect(custom).toMatchObject({ nightStart: { hours: 23, minutes: 30 }, nightStop: { hours: 5, minutes: 15 }, timeoutSeconds: 60, runsDir: "/nl/r", dataDir: "/abs/d", reposFile: "/nl/x.yaml" });
  });

  it("resolves paths against the repo root, not the process cwd", () => {
    const config = loadConfig(bot, true);
    expect(config.root).toBe(repoRoot);
    expect(isAbsolute(config.runsDir) && isAbsolute(config.dataDir) && isAbsolute(config.reposFile)).toBe(true);
    expect(config.runsDir).toBe(join(repoRoot, "runs"));
    expect(existsSync(join(repoRoot, "nightlist"))).toBe(true);
    const elsewhere = process.cwd();
    try {
      process.chdir(tmpdir());
      expect(loadConfig(bot, true).runsDir).toBe(join(repoRoot, "runs"));
    } finally {
      process.chdir(elsewhere);
    }
  });

  it("only needs Telegram for the bot", () => {
    expect(loadConfig({}, false).botToken).toBe("");
    expect(() => loadConfig({}, true)).toThrow(/TELEGRAM_BOT_TOKEN.*TELEGRAM_ALLOWED_USER_ID/);
  });

  it("lists every problem at once", () => {
    try {
      loadConfig({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ALLOWED_USER_ID: "me", NIGHT_START: "late", NIGHT_STOP_NEW_WORK: "25:00", TIRION_TASK_TIMEOUT_SECONDS: "0" }, true);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems).toHaveLength(4);
    }
    expect(() => parseTime("X", "12:60")).toThrow(ConfigError);
  });
});
