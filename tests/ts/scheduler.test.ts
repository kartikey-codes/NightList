import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseTime, repoRoot } from "../../orchestrator/config.ts";
import {
  PyKeyValueState,
  PyNightMemory,
  currentNightKey,
  dateKey,
  morningReportTick,
  nextStop,
  pickSecurityLaneRepo,
  schedulerTick,
  startScheduler,
} from "../../orchestrator/scheduler.ts";
import type { MorningReportDeps, NightMemory, SchedulerDeps } from "../../orchestrator/scheduler.ts";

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

  it("does nothing in the daytime or while busy, but starts with an empty queue", async () => {
    expect(await schedulerTick(deps({ now: () => at(21, 12, 0) }).all)).toBe("daytime");
    expect(await schedulerTick(deps({ isRunning: () => true }).all)).toBe("busy");
    const empty = deps(); // the security lane gives it work even with nothing queued
    expect(await schedulerTick(empty.all)).toBe("started");
    expect(empty.remembered()).toBe("2026-12-21");
  });

  it("startScheduler ticks now and on the interval, and reports errors", async () => {
    const d = deps();
    const errors: unknown[] = [];
    const broken: NightMemory = { get: async () => { throw new Error("state unreadable"); }, set: async () => undefined };
    const handle = startScheduler({ ...d.all, memory: broken }, (e) => errors.push(e), 10);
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

describe("pickSecurityLaneRepo", () => {
  const repos = [
    { name: "plain-a", sonarProjectKey: "", securityLane: false },
    { name: "lane-a", sonarProjectKey: "", securityLane: true },
    { name: "lane-b", sonarProjectKey: "key-b", securityLane: true },
    { name: "sonar-a", sonarProjectKey: "key-a", securityLane: false },
  ];

  it("picks security-lane repos first, then other repos with a sonar project, rotating", () => {
    expect(pickSecurityLaneRepo(repos, 0, 0, 12)).toEqual({ name: "lane-a", nextRotation: 1 });
    expect(pickSecurityLaneRepo(repos, 1, 0, 12)).toEqual({ name: "lane-b", nextRotation: 2 });
    expect(pickSecurityLaneRepo(repos, 2, 0, 12)).toEqual({ name: "sonar-a", nextRotation: 3 });
    expect(pickSecurityLaneRepo(repos, 3, 0, 12)).toEqual({ name: "lane-a", nextRotation: 4 }); // wraps around
  });

  it("stops once the night's cap is reached, and returns null with nothing to pick", () => {
    expect(pickSecurityLaneRepo(repos, 0, 12, 12)).toBeNull();
    expect(pickSecurityLaneRepo([{ name: "plain", sonarProjectKey: "", securityLane: false }], 0, 0, 12)).toBeNull();
  });
});

describe("morningReportTick", () => {
  const at09 = { hours: 9, minutes: 0 };

  function reportDeps(overrides: Partial<MorningReportDeps> = {}) {
    let remembered: string | null = null;
    let nightKey: string | null = "2026-12-21";
    let sent = 0;
    const memory: NightMemory = { get: async () => remembered, set: async (key) => void (remembered = key) };
    const nightMemory: NightMemory = { get: async () => nightKey, set: async (key) => void (nightKey = key) };
    const all: MorningReportDeps = {
      now: () => at(22, 9, 0),
      at: at09,
      memory,
      nightMemory,
      send: async () => void sent++,
      ...overrides,
    };
    return { all, sent: () => sent, remembered: () => remembered, setNightKey: (k: string | null) => { nightKey = k; } };
  }

  it("waits until the report time, then sends once per day", async () => {
    const early = reportDeps({ now: () => at(22, 8, 59) });
    expect(await morningReportTick(early.all)).toBe("waiting");
    expect(early.sent()).toBe(0);

    const d = reportDeps();
    expect(await morningReportTick(d.all)).toBe("sent");
    expect(d.sent()).toBe(1);
    expect(await morningReportTick(d.all)).toBe("already-sent");
    expect(d.sent()).toBe(1);
  });

  it("never sends at 21:00 in the evening", async () => {
    const evening = reportDeps({ now: () => at(22, 21, 0) });
    expect(await morningReportTick(evening.all)).toBe("waiting");
    expect(evening.sent()).toBe(0);
  });

  it("sends at 10:30 if report was missed, and sends exactly once", async () => {
    const d = reportDeps({ now: () => at(22, 10, 30) });
    expect(await morningReportTick(d.all)).toBe("sent");
    expect(d.sent()).toBe(1);
    expect(await morningReportTick(d.all)).toBe("already-sent");
    expect(d.sent()).toBe(1);
  });

  it("does not send if no night has run since the last report", async () => {
    const d = reportDeps();
    d.setNightKey(null);
    expect(await morningReportTick(d.all)).toBe("already-sent");
    expect(d.sent()).toBe(0);
  });
});

describe("PyKeyValueState", () => {
  it("stores several keys in one file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightlist-sec-"));
    const state = new PyKeyValueState(join(dir, "state", "security_lane.json"));
    expect(await state.get("rotation")).toBeNull();
    await state.set("rotation", 3);
    await state.set("count.2026-12-21", 2);
    expect(await state.get("rotation")).toBe(3);
    expect(await state.get("count.2026-12-21")).toBe(2);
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
