import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PyTaskStore } from "../../orchestrator/adapters.ts";
import { main } from "../../orchestrator/main.ts";
import { fakeTelegram, message, until } from "./helpers.ts";

// repos.yaml must live inside the project folder (pathguard.resolve_within checks it against
// the current working directory), so it gets its own unique folder under data/ (git-ignored),
// separate from everything else in setup()'s temp folder.
const reposDirs: string[] = [];

afterEach(() => {
  while (reposDirs.length > 0) {
    rmSync(reposDirs.pop() as string, { recursive: true, force: true });
  }
});

function setup(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nightlist-main-"));
  const reposRoot = join(process.cwd(), "data");
  mkdirSync(reposRoot, { recursive: true });
  const reposDir = mkdtempSync(join(reposRoot, "nightlist-main-repos-"));
  reposDirs.push(reposDir);
  const reposFile = join(reposDir, "repos.yaml");
  writeFileSync(reposFile, `repos:\n  - name: app\n    github: me/app\n    path: ${join(dir, "targets", "app")}\n`);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    DATA_DIR: join(dir, "data"),
    RUNS_DIR: join(dir, "runs"),
    REPOS_FILE: reposFile,
    ...extraEnv,
  } as NodeJS.ProcessEnv;
  const out: string[] = [];
  const err: string[] = [];
  const store = new PyTaskStore({ env: { DATA_DIR: env.DATA_DIR as string } });
  const logText = () =>
    existsSync(env.RUNS_DIR as string)
      ? readdirSync(env.RUNS_DIR as string)
          .filter((name) => name.endsWith(".log"))
          .map((name) => readFileSync(join(env.RUNS_DIR as string, name), "utf8"))
          .join("")
      : "";
  return { dir, env, out, err, store, logText, io: { out: (l: string) => void out.push(l), err: (l: string) => void err.push(l) } };
}

const bot = { TELEGRAM_BOT_TOKEN: "123:TOKEN", TELEGRAM_ALLOWED_USER_ID: "42" };
// "ghost" is not in repos.yaml, so the Builder fails fast without touching git or the network.
const ghost = { id: "gh05", repo: "ghost", title: "haunt", details: "haunt the house" };

describe("main", () => {
  it("prints usage for an unknown command", async () => {
    const s = setup();
    expect(await main(["dance"], s.env, s.io)).toBe(2);
    expect(await main([], s.env, s.io)).toBe(2);
    expect(s.err[0]).toContain("usage: node orchestrator/main.ts");
  });

  it("the bot needs its token and user id", async () => {
    const s = setup();
    expect(await main(["bot"], s.env, s.io)).toBe(2);
    expect(s.err[0]).toContain("missing required value TELEGRAM_BOT_TOKEN");
    expect(s.err[0]).toContain("Copy .env.example");
  });

  it("night with nothing queued reports that and exits 0", async () => {
    const s = setup();
    expect(await main(["night"], s.env, s.io)).toBe(0);
    expect(s.out[0]).toContain("Nothing queued.");
    expect(s.logText()).toContain("night run starting");
    expect(s.logText()).toContain("(Telegram is not configured)");
  });

  it("resume says so in the log and carries on", async () => {
    const s = setup();
    expect(await main(["resume"], s.env, s.io)).toBe(0);
    expect(s.logText()).toContain("resuming from checkpoints");
  });

  it("night sends its messages to Telegram when it is configured", async () => {
    const s = setup(bot);
    const telegram = fakeTelegram();
    await s.store.add([ghost]);
    expect(await main(["night"], s.env, { ...s.io, fetch: telegram.fetch })).toBe(0);
    const texts = telegram.texts();
    expect(texts[0]).toContain("Night run started: 1 task(s) waiting");
    expect(texts.some((t) => t.startsWith("\u274c Failed: ghost: haunt \u2014") && t.includes("repos.yaml or forks.yaml") && !t.includes("\n") && t.length < 250)).toBe(true);
    expect(texts.at(-2)).toContain("1 failed");
    expect((await s.store.get("gh05"))?.status).toBe("failed");
  });

  it("the bot: queues a list from Telegram, shows the queue and runs a task on /run", async () => {
    const s = setup(bot);
    await s.store.add([ghost]);
    const telegram = fakeTelegram([
      message(1, 99, "tonight:\n1. app: sneak in"),
      message(2, 42, "tonight:\n1. app: add a README\n2. nope: x"),
      message(3, 42, "/queue"),
      message(4, 42, "/run 1"),
    ]);
    let stop = () => {};
    const waitForStop = new Promise<void>((resolve) => (stop = resolve));
    const running = main(["bot"], s.env, {
      ...s.io,
      fetch: telegram.fetch,
      waitForStop,
      now: () => new Date(2026, 11, 21, 12, 0), // daytime: the scheduler stays quiet
      pollSec: 1,
      tickMs: 50,
    });
    await until(() => telegram.texts().some((t) => t.startsWith("\u274c Failed: ghost")), 20000);
    stop();
    expect(await running).toBe(0);

    const texts = telegram.texts();
    expect(texts.some((t) => /^Got 1 task for tonight:\n1\. app: add a README/.test(t) && t.includes("unknown repo 'nope'"))).toBe(true);
    expect(texts.some((t) => t.includes("1. \u23f3 ghost: haunt [gh05]") && t.includes("2. \u23f3 app: add a README"))).toBe(true);
    expect(texts.some((t) => t === "Starting task gh05 now.")).toBe(true);
    expect((await s.store.list()).map((t) => t.repo)).toEqual(["ghost", "app"]); // the stranger's list was ignored
    expect(s.out[0]).toContain("NightList bot is up. Night run starts at 22:00");
    expect(s.logText()).toContain("bot stopped");
  });

  it("the bot resumes unfinished work when it restarts", async () => {
    const s = setup(bot);
    await s.store.add([ghost]);
    await s.store.mark("gh05", { status: "running", step: "worktree" });
    const telegram = fakeTelegram();
    let stop = () => {};
    const waitForStop = new Promise<void>((resolve) => (stop = resolve));
    const running = main(["bot"], s.env, { ...s.io, fetch: telegram.fetch, waitForStop, now: () => new Date(2026, 11, 21, 12, 0), pollSec: 1, tickMs: 50 });
    // The worktree step is already done, so the Builder goes on to Tirion, which cannot start here.
    await until(() => telegram.texts().some((t) => t.includes("Night run started")));
    await until(() => s.logText().includes("picked up again at task 1 of 1, step worktree"));
    await until(() => telegram.texts().some((t) => t.includes("1 failed") || t.includes("1 carried")), 20000);
    // this one already fails fast (step 'worktree' is marked done, so it resumes at Tirion and the fake binary cannot start)
    stop();
    expect(await running).toBe(0);
  });

  it("the bot starts the night at NIGHT_START when work is queued", async () => {
    const s = setup(bot);
    s.env.MIN_NIGHT_HOURS = "0"; // the clock is frozen, so do not wait for more work
    await s.store.add([ghost]);
    const telegram = fakeTelegram();
    let stop = () => {};
    const waitForStop = new Promise<void>((resolve) => (stop = resolve));
    const running = main(["bot"], s.env, { ...s.io, fetch: telegram.fetch, waitForStop, now: () => new Date(2026, 11, 21, 22, 5), pollSec: 1, tickMs: 50 });
    await until(() => telegram.texts().some((t) => t.includes("1 failed")), 20000);
    stop();
    expect(await running).toBe(0);
    expect(readFileSync(join(s.dir, "data", "state", "scheduler.json"), "utf8")).toContain("2026-12-21");
    expect(telegram.texts().filter((t) => t.includes("Night run started"))).toHaveLength(1); // only once
  });

  it("the bot exits 1 when Telegram rejects the token", async () => {
    const s = setup(bot);
    const telegram = fakeTelegram([], { tokenOk: false });
    expect(await main(["bot"], s.env, { ...s.io, fetch: telegram.fetch, pollSec: 1 })).toBe(1);
    expect(s.err[0]).toContain("Telegram rejected the bot token");
  });
});
