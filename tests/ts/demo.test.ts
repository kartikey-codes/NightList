import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDemoResult,
  demoLogHighlights,
  makeDemoCrew,
  readTonightTasks,
  runDemo,
  runDemoNight,
  setupDemo,
  waitForTirionStart,
} from "../../orchestrator/demo.ts";

describe("demo.ts", () => {
  it("readTonightTasks reads the 3 tasks from demo/tonight.txt", () => {
    const tasks = readTonightTasks();
    expect(tasks.length).toBe(3);
    expect(tasks[0].repo).toBe("demo-app");
    expect(new Set(tasks.map((t) => t.id)).size).toBe(3);
  });

  it("setupDemo makes a local git repo and a fake tirion binary", () => {
    const root = mkdtempSync(join(tmpdir(), "nightlist-demo-test-"));
    try {
      const paths = setupDemo(root);
      expect(existsSync(join(paths.demoApp, ".git"))).toBe(true);
      expect(existsSync(join(paths.demoApp, "NOTES.md"))).toBe(true);
      expect(existsSync(paths.tirionBin)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs the night in-process, resumes, and every task ends done with one PR each", async () => {
    const root = mkdtempSync(join(tmpdir(), "nightlist-demo-test-"));
    try {
      const paths = setupDemo(root);
      const { deps } = makeDemoCrew(paths);
      await deps.store.add(readTonightTasks());

      await runDemoNight(paths, false);

      // This run never crashes, so neither "picked up again" nor task 2's kill+resume count
      // (checked by the end-to-end kill/resume test below) applies here; every other check must
      // still pass.
      const checks = await checkDemoResult(paths);
      for (const check of checks) {
        if (check.name.includes("picked up again") || check.name.includes("killed once and resumed once")) continue;
        expect(check.pass, `${check.name}: ${check.detail}`).toBe(true);
      }

      const notes = readFileSync(join(paths.demoApp, "NOTES.md"), "utf8");
      expect(notes).toContain("Tonight's notes");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("resuming from checkpoints with nothing in flight logs it and still finishes", async () => {
    const root = mkdtempSync(join(tmpdir(), "nightlist-demo-test-"));
    try {
      const paths = setupDemo(root);
      const { deps } = makeDemoCrew(paths);
      await deps.store.add(readTonightTasks());
      await runDemoNight(paths, false);
      // A second "resume" run after everything is done should be a no-op and not error.
      await runDemoNight(paths, true);
      const tasks = await deps.store.list();
      expect(tasks.every((t) => t.status === "done")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("runs the whole demo end to end (kill, resume, checks) and exits 0", async () => {
    const code = await runDemo({ keep: false });
    expect(code).toBe(0);
  }, 90_000);

  it("waitForTirionStart only returns true once calls.log also has the session's line", async () => {
    const root = mkdtempSync(join(tmpdir(), "nightlist-demo-test-"));
    try {
      const paths = setupDemo(root);
      mkdirSync(paths.runsDir, { recursive: true });
      const eventsPath = join(paths.runsDir, "events.jsonl");
      writeFileSync(eventsPath, `${JSON.stringify({ agent: "builder", task: "demo-2", message: "running tirion (session nl-demo-2) in /x" })}\n`);

      // The event line is there but calls.log is not yet: must not report Tirion started.
      const tooEarly = await waitForTirionStart(paths, "demo-2", 300);
      expect(tooEarly).toBe(false);

      appendFileSync(paths.tirionCallsLog, "--prompt @x --session-id nl-demo-2 --resume-existing\n");
      const nowStarted = await waitForTirionStart(paths, "demo-2", 2_000);
      expect(nowStarted).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("demoLogHighlights prints only fixed labels and known task ids, never text from the file", async () => {
    const root = mkdtempSync(join(tmpdir(), "nightlist-demo-test-"));
    try {
      const paths = setupDemo(root);
      mkdirSync(paths.runsDir, { recursive: true });
      const eventsPath = join(paths.runsDir, "events.jsonl");
      const events = [
        { agent: "builder", task: "demo-1", message: "running tirion (session nl-demo-1) in /tmp/evil $(rm -rf /)" },
        { agent: "supervisor", task: null, message: "resuming from checkpoints" },
        { agent: "supervisor", task: "demo-2", message: "picked up again at task 2 of 3, step tirion" },
        { agent: "supervisor", task: "demo-2", message: "done: https://example.invalid/demo-app/pull/1" },
        { agent: "builder", task: "not-a-real-task", message: "running tirion (session nl-not-a-real-task) in /x" },
      ];
      writeFileSync(eventsPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

      const highlights = demoLogHighlights(paths, ["demo-1", "demo-2", "demo-3"]);

      expect(highlights).toEqual([
        "task started: demo-1",
        "resuming from checkpoints",
        "picked up again: demo-2",
        "task done: demo-2",
        "task started",
      ]);
      expect(highlights.join("\n")).not.toContain("rm -rf");
      expect(highlights.join("\n")).not.toContain("example.invalid");
      expect(highlights.join("\n")).not.toContain("not-a-real-task");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("checkDemoResult catches a broken run", () => {
    async function freshDoneRun() {
      const root = mkdtempSync(join(tmpdir(), "nightlist-demo-test-"));
      const paths = setupDemo(root);
      const { deps } = makeDemoCrew(paths);
      await deps.store.add(readTonightTasks());
      await runDemoNight(paths, false);
      return { root, paths, deps };
    }

    it("fails \"task 1 was not run again\" when tirion ran twice for task 1", async () => {
      const { root, paths } = await freshDoneRun();
      try {
        appendFileSync(paths.tirionCallsLog, "--prompt @x --session-id nl-demo-1 --resume-existing\n");
        const checks = await checkDemoResult(paths);
        const check = checks.find((c) => c.name === "task 1 was not run again")!;
        expect(check.pass).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);

    it("fails the all-done check when a task is marked failed", async () => {
      const { root, paths, deps } = await freshDoneRun();
      try {
        await deps.store.mark("demo-2", { status: "failed", reason: "pretend it broke" });
        const checks = await checkDemoResult(paths);
        const check = checks.find((c) => c.name.startsWith("all 3 tasks are done"))!;
        expect(check.pass).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);

    it("fails the all-done check when a task has a duplicate PR", async () => {
      const { root, paths } = await freshDoneRun();
      try {
        const state = JSON.parse(readFileSync(paths.gitStateFile, "utf8"));
        state.published.push({ ...state.published[0] });
        writeFileSync(paths.gitStateFile, JSON.stringify(state, null, 2));
        const checks = await checkDemoResult(paths);
        const check = checks.find((c) => c.name.startsWith("all 3 tasks are done"))!;
        expect(check.pass).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);

    it('fails the "picked up again" check when the night never crashed', async () => {
      const { root, paths } = await freshDoneRun();
      try {
        const checks = await checkDemoResult(paths);
        const check = checks.find((c) => c.name.includes("picked up again"))!;
        expect(check.pass).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
  });
});
