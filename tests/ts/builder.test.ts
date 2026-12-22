import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  commitBuild,
  commitMessage,
  interpretTirion,
  minimalEnv,
  renderTaskMd,
  runSonarFix,
  runTirion,
  sonarFixSessionId,
  taskDir,
  writeAtomic,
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

  it("adds the finding's message when a security-lane task is missing it", () => {
    const text = renderTaskMd({
      ...task,
      source: "sonar",
      rule: "python:S8707",
      file: "nightlist/config.py",
      line: 42,
      message: "Refactor this function to reduce its cyclomatic complexity.",
    });
    expect(text).toContain("Message: Refactor this function to reduce its cyclomatic complexity.");
  });

  it("adds a 'What SonarQube reports' section with the current findings when given sonarFindings", () => {
    const text = renderTaskMd(task, {
      findings: [
        { rule: "python:S1", severity: "CRITICAL", file: "a.py", line: 1, message: "a vulnerability" },
      ],
      failedConditions: [{ metric: "new_coverage", actual: "60.0", threshold: "80.0" }],
    });
    expect(text).toContain("## What SonarQube reports");
    expect(text).toContain("Tirion is offline");
    expect(text).toContain("python:S1 (CRITICAL) a.py:1");
    expect(text).toContain("failed gate condition: new_coverage is 60.0, threshold 80.0");
  });

  it("has no SonarQube section when sonarFindings is not given", () => {
    expect(renderTaskMd(task)).not.toContain("What SonarQube reports");
  });

  it("says there are no findings or failed conditions when sonarFindings is empty", () => {
    const text = renderTaskMd(task, { findings: [], failedConditions: [] });
    expect(text).toContain("SonarQube reports no open findings and no failed gate condition.");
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

  it("a stream-ended-early error is retryable too", () => {
    expect(
      interpretTirion({ exitCode: 1, stdout: "", stderr: "stream ended before completion" }, path),
    ).toMatchObject({ kind: "retryable" });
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
      "allow-and-record",
      "--cd",
      "/wt/ab12cd34",
      "--timeout",
      "900",
    ]);
    expect(seen[0].args).not.toContain("--allow-network");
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

  it("gives up after the retries, fallback included, and reports retryable", async () => {
    let calls = 0;
    const result = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      retries: 1,
      fallbackProfile: "",
      sleep: async () => undefined,
      exec: async () => {
        calls += 1;
        return { exitCode: 75, stdout: "", stderr: "lost" };
      },
    });
    // 2 in-session tries (retries: 1), then one fresh session try; no fallback is configured.
    expect(calls).toBe(3);
    expect(result.kind).toBe("retryable");
    expect(result.freshSession).toBe(true);
    expect(result.retries).toBe(2);
  });

  it("drops every try in the same session, then succeeds in one fresh session", async () => {
    const sessionIds: string[] = [];
    const sleeps: number[] = [];
    let calls = 0;
    const result = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      fallbackProfile: "",
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      exec: async (_command, args) => {
        calls += 1;
        sessionIds.push(args[args.indexOf("--session-id") + 1]);
        if (calls <= 4) return { exitCode: 75, stdout: "", stderr: "lost" };
        return ok();
      },
    });
    expect(calls).toBe(5);
    expect(sessionIds.slice(0, 4)).toEqual(Array(4).fill(`nl-${task.id}`));
    expect(sessionIds[4]).toBe(`nl-${task.id}-r2`);
    expect(sleeps).toEqual([30_000, 60_000, 120_000]);
    expect(result.ok).toBe(true);
    expect(result.freshSession).toBe(true);
    expect(result.retries).toBe(4);
  });

  it("passes --resume-existing on the fresh session call too", async () => {
    const seenArgs: string[][] = [];
    await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      fallbackProfile: "",
      sleep: async () => undefined,
      exec: async (_command, args) => {
        seenArgs.push(args);
        return args.includes(`nl-${task.id}-r2`) ? ok() : { exitCode: 75, stdout: "", stderr: "lost" };
      },
    });
    const freshCall = seenArgs.find((args) => args.includes(`nl-${task.id}-r2`));
    expect(freshCall).toBeDefined();
    expect(freshCall).toContain("--resume-existing");
  });

  it("treats a stream-ended-early error as a dropped reply too", async () => {
    let calls = 0;
    const result = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      fallbackProfile: "",
      sleep: async () => undefined,
      exec: async () => {
        calls += 1;
        return { exitCode: 1, stdout: "", stderr: "stream ended before completion" };
      },
    });
    expect(calls).toBe(5);
    expect(result.kind).toBe("retryable");
    expect(result.freshSession).toBe(true);
  });

  it("returns retryable when the fresh session drops too", async () => {
    let calls = 0;
    const result = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      fallbackProfile: "",
      sleep: async () => undefined,
      exec: async () => {
        calls += 1;
        return { exitCode: 75, stdout: "", stderr: "lost" };
      },
    });
    // 4 in-session tries plus one fresh-session try, no fallback configured.
    expect(calls).toBe(5);
    expect(result.kind).toBe("retryable");
    expect(result.freshSession).toBe(true);
  });

  it("does not add extra tries for a timeout or a plain failure", async () => {
    let calls = 0;
    const timeoutResult = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      fallbackProfile: "",
      sleep: async () => undefined,
      exec: async () => {
        calls += 1;
        return { exitCode: 143, stdout: "", stderr: "" };
      },
    });
    expect(calls).toBe(1);
    expect(timeoutResult.kind).toBe("timeout");
    expect(timeoutResult.freshSession).toBe(false);

    calls = 0;
    const failedResult = await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      fallbackProfile: "",
      sleep: async () => undefined,
      exec: async () => {
        calls += 1;
        return { exitCode: 1, stdout: "", stderr: "oops" };
      },
    });
    expect(calls).toBe(1);
    expect(failedResult.kind).toBe("failed");
    expect(failedResult.freshSession).toBe(false);
  });

  it("uses allow-and-record for permissions and never passes --allow-network", async () => {
    const seenArgs: string[][] = [];
    await runTirion(task, "/wt", {
      runsDir: dir(),
      timeoutSeconds: 5,
      tirionBin: "tirion",
      fallbackProfile: "",
      exec: async (_command, args) => {
        seenArgs.push(args);
        return args.includes(`nl-${task.id}`) ? { exitCode: 75, stdout: "", stderr: "lost" } : ok();
      },
      sleep: async () => undefined,
    });
    expect(seenArgs.length).toBeGreaterThan(0);
    for (const args of seenArgs) {
      expect(args).toContain("--prompt-permission-mode");
      expect(args[args.indexOf("--prompt-permission-mode") + 1]).toBe("allow-and-record");
      expect(args).not.toContain("--allow-network");
    }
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

describe("sonarFixSessionId / runSonarFix", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "nightlist-builder-sonar-"));

  it("resumes the normal session when tirion.json is missing", () => {
    expect(sonarFixSessionId(task.id, dir())).toBe(`nl-${task.id}`);
  });

  it("resumes the normal session when tirion.json is unreadable", () => {
    const runsDir = dir();
    mkdirSync(taskDir(runsDir, task.id), { recursive: true });
    writeAtomic(join(taskDir(runsDir, task.id), "tirion.json"), "not json");
    expect(sonarFixSessionId(task.id, runsDir)).toBe(`nl-${task.id}`);
  });

  it("resumes the normal session when the last attempt was not a fresh session", () => {
    const runsDir = dir();
    mkdirSync(taskDir(runsDir, task.id), { recursive: true });
    writeAtomic(
      join(taskDir(runsDir, task.id), "tirion.json"),
      JSON.stringify([{ attempt: 1, kind: "ok" }, { attempt: 2, kind: "ok" }]),
    );
    expect(sonarFixSessionId(task.id, runsDir)).toBe(`nl-${task.id}`);
  });

  it("resumes the fresh session when the last saved attempt ran there", () => {
    const runsDir = dir();
    mkdirSync(taskDir(runsDir, task.id), { recursive: true });
    writeAtomic(
      join(taskDir(runsDir, task.id), "tirion.json"),
      JSON.stringify([{ attempt: 1, kind: "retryable" }, { attempt: 2, fresh_session: true, kind: "ok" }]),
    );
    expect(sonarFixSessionId(task.id, runsDir)).toBe(`nl-${task.id}-r2`);
  });

  it("runSonarFix resumes the fresh session id when that is where the task last ran", async () => {
    const runsDir = dir();
    mkdirSync(taskDir(runsDir, task.id), { recursive: true });
    writeAtomic(
      join(taskDir(runsDir, task.id), "tirion.json"),
      JSON.stringify([{ attempt: 1, fresh_session: true, kind: "ok" }]),
    );
    const seen: string[][] = [];
    await runSonarFix(
      task,
      "/wt",
      { runsDir, timeoutSeconds: 5, tirionBin: "tirion", exec: async (_c, args) => { seen.push(args); return ok(); } },
      [],
      1,
    );
    expect(seen[0]).toContain(`nl-${task.id}-r2`);
    expect(seen[0]).toContain("--resume-existing");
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
