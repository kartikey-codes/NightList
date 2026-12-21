import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  commitBuild,
  commitMessage,
  interpretTirion,
  minimalEnv,
  renderTaskMd,
  runTirion,
  taskDir,
} from "../../orchestrator/builder.ts";
import type { ExecFn, ExecResult } from "../../orchestrator/builder.ts";
import type { Task } from "../../orchestrator/types.ts";

const task: Task = {
  id: "ab12cd34",
  repo: "app",
  title: "add a README",
  details: "add a README with setup steps",
  status: "running",
  step: "worktree",
  attempts: 1,
  base: "main",
};

const ok = (extra = {}): ExecResult => ({
  exitCode: 0,
  stderr: "",
  stdout: JSON.stringify({ outcome: { status: "succeeded" }, final_text: "done", session_id: "sess_1", usage: { in: 1 }, ...extra }),
});

describe("minimalEnv", () => {
  it("keeps PATH, HOME and provider variables only", () => {
    const env = minimalEnv({
      PATH: "/bin",
      HOME: "/home/x",
      GEMINI_API_KEY: "g",
      ANTHROPIC_API_KEY: "a",
      TIRION_VORTEX_TOKEN: "t",
      TELEGRAM_BOT_TOKEN: "no",
      GITHUB_TOKEN: "no",
      SONAR_TOKEN: "no",
      EMPTY: "",
      GOOGLE_CLOUD_PROJECT: "",
    });
    expect(Object.keys(env).sort()).toEqual(["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "HOME", "PATH", "TIRION_VORTEX_TOKEN"]);
  });

  it("defaults to process.env", () => {
    expect(minimalEnv().PATH).toBe(process.env.PATH);
  });
});

describe("task.md", () => {
  it("has the repo, title, details and the rules", () => {
    const text = renderTaskMd(task);
    expect(text).toContain("Repo: app");
    expect(text).toContain("Title: add a README");
    expect(text).toContain("add a README with setup steps");
    for (const rule of ["smallest focused change", "Add or update tests", "secrets", "Never run git commit"]) {
      expect(text).toContain(rule);
    }
    expect(renderTaskMd({ ...task, details: "" })).toContain("add a README");
  });

  it("is under ~40 lines and stays stable (snapshot)", () => {
    const text = renderTaskMd(task);
    expect(text.split("\n").length).toBeLessThanOrEqual(42);
    expect(text).toMatchSnapshot();
  });

  it("tells Tirion which SonarQube finding to fix when the task came from the security lane", () => {
    const text = renderTaskMd({
      ...task,
      source: "sonar",
      rule: "python:S8707",
      file: "nightlist/config.py",
      line: 42,
    });
    expect(text).toContain("python:S8707");
    expect(text).toContain("nightlist/config.py:42");
    expect(text).toContain("don't touch unrelated code");
    expect(text).toMatchSnapshot();
  });
});

describe("interpretTirion", () => {
  const path = "/x/tirion.json";
  it("reads outcome, final text, session and usage", () => {
    expect(interpretTirion(ok(), path)).toMatchObject({
      ok: true,
      kind: "ok",
      status: "succeeded",
      finalText: "done",
      sessionId: "sess_1",
      usage: { in: 1 },
      resultPath: path,
    });
  });

  it("exit 75 is retryable and 143 a timeout", () => {
    expect(interpretTirion({ exitCode: 75, stdout: "", stderr: "lost" }, path)).toMatchObject({ kind: "retryable", ok: false, error: "lost" });
    expect(interpretTirion({ exitCode: 75, stdout: "", stderr: "" }, path).error).toContain("exit 75");
    expect(interpretTirion({ exitCode: 143, stdout: "", stderr: "" }, path)).toMatchObject({ kind: "timeout" });
    expect(interpretTirion({ exitCode: 143, stdout: "", stderr: "stopped" }, path).error).toBe("stopped");
  });

  it("other failures keep the error Tirion reported", () => {
    const failed = interpretTirion(
      { exitCode: 1, stdout: JSON.stringify({ outcome: { status: "failed" }, error: "tool error" }), stderr: "" },
      path,
    );
    expect(failed).toMatchObject({ kind: "failed", ok: false, status: "failed" });
    expect(failed.error).toBe("tirion exited with 1: tool error");
    expect(interpretTirion({ exitCode: 2, stdout: "", stderr: "" }, path).error).toBe("tirion exited with 2");
  });

  it("exit 0 with a failed or missing result is a failure", () => {
    expect(interpretTirion(ok({ outcome: { status: "failed" } }), path)).toMatchObject({ ok: false, kind: "failed" });
    expect(interpretTirion({ exitCode: 0, stdout: "plain text", stderr: "" }, path).error).toContain("no result");
  });

  it("a binary that cannot start is a failure", () => {
    expect(interpretTirion({ exitCode: null, stdout: "", stderr: "", spawnError: "ENOENT" }, path).error).toContain("could not start tirion");
  });

  it("accepts the alternative field names", () => {
    const result = interpretTirion(
      { exitCode: 0, stderr: "", stdout: JSON.stringify({ status: "completed", answer: "hi", outcome: { session_id: "s2" } }) },
      path,
    );
    expect(result).toMatchObject({ ok: true, finalText: "hi", sessionId: "s2", status: "completed" });
  });
});

describe("runTirion", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "nightlist-builder-"));

  it("runs the exact command line with a minimal env and saves tirion.json", async () => {
    const runsDir = dir();
    const seen: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
    const exec: ExecFn = async (command, args, options) => {
      seen.push({ command, args, env: options.env });
      return ok();
    };
    const result = await runTirion(task, "/wt/ab12cd34", {
      runsDir,
      timeoutSeconds: 900,
      tirionBin: "tirion",
      sourceEnv: { PATH: "/bin", HOME: "/h", GITHUB_TOKEN: "secret", GEMINI_API_KEY: "g" },
      exec,
    });
    const taskMd = join(taskDir(runsDir, task.id), "task.md");
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].command).toBe("tirion");
    expect(seen[0].args).toEqual([
      "--prompt",
      `@${taskMd}`,
      "--session-id",
      `nl-${task.id}`,
      "--resume-existing",
      "--format",
      "result-json",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--cd",
      "/wt/ab12cd34",
      "--timeout",
      "900",
    ]);
    expect(seen[0].env).toEqual({ PATH: "/bin", HOME: "/h", GEMINI_API_KEY: "g" });
    expect(readFileSync(taskMd, "utf8")).toContain("Repo: app");
    const saved = JSON.parse(readFileSync(result.resultPath, "utf8"));
    expect(saved[0]).toMatchObject({ task_id: task.id, kind: "ok", exit_code: 0, attempt: 1 });
    expect(saved[0].result.final_text).toBe("done");
  });

  it("uses $TIRION_BIN when no binary is given, and retries exit 75 after a pause", async () => {
    const previous = process.env.TIRION_BIN;
    process.env.TIRION_BIN = "/opt/tirion";
    const commands: string[] = [];
    const sleeps: number[] = [];
    const replies = [{ exitCode: 75, stdout: "", stderr: "lost" }, { exitCode: 75, stdout: "", stderr: "lost" }, ok()];
    try {
      const result = await runTirion(task, "/wt", {
        runsDir: dir(),
        timeoutSeconds: 5,
        exec: async (command) => {
          commands.push(command);
          return replies.shift() as ExecResult;
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        retryDelayMs: 7,
      });
      expect(result.ok).toBe(true);
      expect(commands).toEqual(["/opt/tirion", "/opt/tirion", "/opt/tirion"]);
      expect(sleeps).toEqual([7, 7]);
    } finally {
      if (previous === undefined) delete process.env.TIRION_BIN;
      else process.env.TIRION_BIN = previous;
    }
  });

  it("gives up after the retries and reports retryable", async () => {
    let calls = 0;
    const result = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      retries: 1,
      sleep: async () => undefined,
      exec: async () => {
        calls += 1;
        return { exitCode: 75, stdout: "", stderr: "lost" };
      },
    });
    expect(calls).toBe(3);
    expect(result.kind).toBe("retryable");
  });

  it("runs a real process when no exec is injected, and reports a missing binary", async () => {
    const result = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "/definitely/not/tirion",
      sourceEnv: { PATH: process.env.PATH },
    });
    expect(result).toMatchObject({ ok: false, kind: "failed" });
    expect(result.error).toContain("could not start tirion");
  });
});

describe("forceFallback", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "nightlist-builder-forcefb-"));

  it("skips the claude attempts and runs the fallback profile directly", async () => {
    const seen: Array<{ args: string[] }> = [];
    const exec: ExecFn = async (command, args) => {
      seen.push({ args });
      return ok();
    };
    const result = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      forceFallback: true,
      fallbackProfile: "gemini",
      fallbackModel: "gemini-pro-latest",
      exec,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].args).toContain("--build-provider-profile");
    expect(seen[0].args).toContain("gemini");
    expect(seen[0].args).toContain(`nl-${task.id}-gemini`);
    expect(result.provider).toBe("gemini");
    expect(result.fellBack).toBe(true);
    expect(result.ok).toBe(true);
  });
});

describe("commitBuild", () => {
  it("commits with the crew's message", async () => {
    const calls: unknown[][] = [];
    const info = await commitBuild(task, "/wt", async (...args) => {
      calls.push(args);
      return { committed: true, sha: "abc", ahead: 1 };
    });
    expect(info.sha).toBe("abc");
    expect(calls).toEqual([["/wt", "nightlist(ab12cd34): add a README", "main"]]);
    expect(commitMessage(task)).toBe("nightlist(ab12cd34): add a README");
  });
});
