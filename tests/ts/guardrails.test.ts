import { describe, expect, it } from "vitest";
import type { ExecFn } from "../../orchestrator/builder.ts";
import { isProtectedPath, protectedPaths, runSecretsScan } from "../../orchestrator/guardrails.ts";

describe("isProtectedPath", () => {
  it("flags .env files, git metadata and common secret names", () => {
    for (const path of [".env", ".env.local", "sub/.env.production", ".git/config", "a/.git/HEAD", "secrets.json", "config/secret.yaml", ".ssh/id_rsa", ".aws/credentials"]) {
      expect(isProtectedPath(path)).toBe(true);
    }
  });

  it("leaves ordinary source files alone", () => {
    for (const path of ["src/app.ts", "README.md", "package.json", "environment.ts"]) {
      expect(isProtectedPath(path)).toBe(false);
    }
  });

  it("protectedPaths filters a list", () => {
    expect(protectedPaths(["src/app.ts", ".env", "docs/.env.example"])).toEqual([".env", "docs/.env.example"]);
  });
});

describe("runSecretsScan", () => {
  it("reports unavailable when --help fails to start", async () => {
    const exec: ExecFn = async () => ({ exitCode: null, stdout: "", stderr: "", spawnError: "ENOENT" });
    const result = await runSecretsScan("/wt", { exec, env: {} });
    expect(result).toMatchObject({ available: false, blocked: false });
  });

  it("reports unavailable when --help exits non-zero", async () => {
    const exec: ExecFn = async () => ({ exitCode: 1, stdout: "", stderr: "unknown command" });
    const result = await runSecretsScan("/wt", { exec, env: {} });
    expect(result.available).toBe(false);
  });

  it("is clean when the scan exits 0", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_cmd, args) => {
      calls.push(args);
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {} });
    expect(result).toEqual({ available: true, blocked: false, summary: "no secrets found" });
    expect(calls[1]).toContain("--json");
    expect(calls[1]).toContain("/wt");
  });

  it("blocks when the scan finds something", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan <path>", stderr: "" };
      return { exitCode: 1, stdout: "found 1 secret: AWS_SECRET_ACCESS_KEY\nin config.py", stderr: "" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {} });
    expect(result.available).toBe(true);
    expect(result.blocked).toBe(true);
    expect(result.summary).toBe("found 1 secret: AWS_SECRET_ACCESS_KEY");
  });
});
