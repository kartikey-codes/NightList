import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseList } from "../../orchestrator/adapters.ts";
import { newNightState } from "../../orchestrator/night.ts";
import { HELP, createBot, createHandler, createNotifier, splitMessage } from "../../orchestrator/telegram.ts";
import type { NightControl } from "../../orchestrator/telegram.ts";
import { fakeTelegram, makeCrew, message, task, until } from "./helpers.ts";

function control(overrides: Partial<NightControl> = {}): NightControl & { started: Array<string | undefined> } {
  const started: Array<string | undefined> = [];
  return {
    state: newNightState(),
    startsAt: "22:00",
    start: (only) => {
      started.push(only);
      return true;
    },
    ...overrides,
    started,
  };
}

describe("the command handler", () => {
  const reposDirs: string[] = [];

  afterEach(() => {
    while (reposDirs.length > 0) {
      rmSync(reposDirs.pop() as string, { recursive: true, force: true });
    }
  });

  it("queues a tonight list with the real parser, reports duplicates and unclear items", async () => {
    // repos.yaml must live inside the project folder (pathguard.resolve_within checks it against
    // the current working directory), so it gets its own unique folder under data/ (git-ignored).
    const reposRoot = join(process.cwd(), "data");
    mkdirSync(reposRoot, { recursive: true });
    const dir = mkdtempSync(join(reposRoot, "nightlist-repos-"));
    reposDirs.push(dir);
    const reposFile = join(dir, "repos.yaml");
    writeFileSync(reposFile, "repos:\n  - name: RAG_Chatbot\n    github: me/RAG_Chatbot\n  - name: bfhlcampus\n    github: me/bfhlcampus\n");
    const crew = makeCrew();
    crew.deps.parse = (text) => parseList(text, { reposFile });
    const handle = createHandler({ crew: crew.deps, night: control() });

    const list = "tonight:\n1. rag_chatbot: add a README\n2. nosuchrepo: do something";
    const first = await handle(list);
    expect(first).toMatch(/^Got 1 task for tonight:\n1\. RAG_Chatbot: add a README \[[0-9a-f]{8}\]/);
    expect(first).toContain("I could not place these");
    expect(first).toContain("unknown repo 'nosuchrepo'");
    expect(await handle(list)).toContain("Got 1 task for tonight (1 already queued)");
    expect(await crew.deps.store.list()).toHaveLength(1);
  });

  it("answers /queue, /report and unknown text", async () => {
    const crew = makeCrew();
    const handle = createHandler({ crew: crew.deps, night: control(), now: () => new Date("2026-12-21T05:00:00Z") });
    expect(await handle("/queue")).toBe("The queue is empty.");
    await crew.deps.store.add([task("aa11"), task("bb22")]);
    await crew.deps.store.mark("aa11", { status: "done", prUrl: "https://pr/1" });
    expect(await handle("/queue")).toContain("1. \u2705 app: do aa11 [aa11] https://pr/1\n2. \u23f3 app: do bb22 [bb22]");
    const report = await handle("/report@nightlist_bot");
    expect(report).toContain("Good morning! 1 done, 0 failed, 0 carried over, 1 not finished.");
    expect(report).toContain("Done:\n- app: do aa11 https://pr/1 \u2014 SonarQube not checked");
    expect(report).toContain("Numbers: 2 tasks, 0 Tirion runs, 0 resumes, 0 fallbacks, 0 crashes, 0 PRs waiting for review.");
    expect(await handle("/help")).toBe(HELP);
    expect(await handle("/start")).toBe(HELP);
  });

  it("/status: idle, then running with the current task", async () => {
    const crew = makeCrew();
    await crew.deps.store.add([task("aa11")]);
    const night = control();
    const handle = createHandler({ crew: crew.deps, night, now: () => new Date("2026-12-21T01:12:00Z") });
    expect(await handle("/status")).toBe("Idle. 1 task waiting. The night run starts at 22:00; /run starts it now.");

    night.state.running = true;
    night.state.startedAt = new Date("2026-12-21T00:00:00Z");
    night.state.total = 3;
    night.state.finished = 1;
    expect(await handle("/status")).toContain("Between tasks.");
    night.state.current = { id: "aa11", repo: "app", title: "do aa11", startedAt: new Date("2026-12-21T01:00:00Z"), step: "tirion" };
    expect(await handle("/status")).toContain("1 of 3 finished. Working on app: do aa11 [aa11] for 12 min, last step tirion.");
    night.state.current = { ...night.state.current, startedAt: new Date("2026-12-21T01:11:50Z"), step: null };
    expect(await handle("/status")).toContain("for under a minute.");
  });

  it("/run starts everything, one task by number or id, and refuses what makes no sense", async () => {
    const crew = makeCrew();
    const night = control();
    const handle = createHandler({ crew: crew.deps, night });
    expect(await handle("/run")).toBe("Nothing queued to run.");

    await crew.deps.store.add([task("aa11"), task("bb22"), task("cc33")]);
    await crew.deps.store.mark("cc33", { status: "done" });
    expect(await handle("/run")).toBe("Starting the night run now: 2 tasks.");
    expect(await handle("/run 2")).toBe("Starting task bb22 now.");
    expect(await handle("/run aa11")).toBe("Starting task aa11 now.");
    expect(night.started).toEqual([undefined, "bb22", "aa11"]);
    expect(await handle("/run 3")).toBe("Task cc33 is done; nothing to run.");
    expect(await handle("/run 9")).toBe("No task 9. /queue lists them.");
    expect(await handle("/run zzzz")).toBe("No task zzzz. /queue lists them.");

    night.state.running = true;
    expect(await handle("/run")).toContain("already in progress");
    night.state.running = false;
    const busy = createHandler({ crew: crew.deps, night: control({ start: () => false }) });
    expect(await busy("/run")).toContain("already in progress");
    await crew.deps.store.mark("aa11", { status: "done" });
    await crew.deps.store.mark("bb22", { status: "done" });
    expect(await handle("/run")).toBe("Nothing queued to run.");
  });
});

describe("the gateway", () => {
  const options = (crew: ReturnType<typeof makeCrew>, telegram: ReturnType<typeof fakeTelegram>, handler: (t: string) => Promise<string>) => ({
    token: "123:SECRET",
    allowedUserId: "42",
    handler,
    log: crew.deps.log,
    fetch: telegram.fetch,
    timeoutSec: 1,
    errorBackoffMs: 5,
    sleep: async () => undefined,
  });

  it("answers the allowed user and ignores everyone else", async () => {
    const crew = makeCrew();
    const telegram = fakeTelegram([
      message(1, 99, "/queue"), // a stranger
      message(2, 42, "/queue", "supergroup", -100), // the right user, but in a group
      message(3, 42, "/queue"),
    ]);
    const seen: string[] = [];
    const bot = createBot(options(crew, telegram, async (text) => {
      seen.push(text);
      return "the queue answer";
    }));
    expect(await bot.start()).toBe(true);
    await until(() => telegram.texts().includes("the queue answer"));
    bot.stop();

    expect(seen).toEqual(["/queue"]); // only the owner's DM reached the handler
    expect([...telegram.chats()]).toEqual(["42"]);
    await until(() => crew.logText().includes("[telegram] task=- ignored a message from user 99"));
    expect(crew.logText()).not.toContain("/queue"); // what strangers write is never logged
  });

  it("replies with a plain error line when the handler throws, and logs why", async () => {
    const crew = makeCrew();
    const telegram = fakeTelegram([message(1, 42, "/queue")]);
    const bot = createBot(options(crew, telegram, async () => {
      throw new Error("queue exploded");
    }));
    await bot.start();
    await until(() => telegram.texts().some((t) => t.includes("Something went wrong")));
    bot.stop();
    await until(() => crew.logText().includes("turn failed"));
  });

  it("refuses to start with a bad token", async () => {
    const crew = makeCrew();
    const bot = createBot(options(crew, fakeTelegram([], { tokenOk: false }), async () => ""));
    expect(await bot.start()).toBe(false);
  });
});

describe("notifications", () => {
  it("sends to the operator, splitting long text", async () => {
    const telegram = fakeTelegram();
    const notify = createNotifier("123:T", "42", telegram.fetch);
    await notify(`${"line\n".repeat(1500)}end`);
    const sends = telegram.calls.filter((c) => c.method === "sendMessage");
    expect(sends.length).toBeGreaterThan(1);
    expect(sends.every((c) => c.body?.chat_id === "42" && String(c.body?.text).length <= 4000)).toBe(true);
  });

  it("throws when Telegram refuses", async () => {
    const refusing = (async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: "chat not found" }), { status: 400 })) as unknown as typeof fetch;
    await expect(createNotifier("123:T", "42", refusing)("hi")).rejects.toThrow("telegram refused the message");
  });

  it("splitMessage keeps lines whole and cuts only giant ones", () => {
    expect(splitMessage("a\nb", 10)).toEqual(["a\nb"]);
    expect(splitMessage("aaaa\nbbbb\ncccc", 9)).toEqual(["aaaa\nbbbb", "cccc"]);
    expect(splitMessage("x".repeat(25), 10)).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
    expect(splitMessage("")).toEqual([]);
  });
});
