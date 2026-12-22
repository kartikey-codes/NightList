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

  it("warns (not blocks) on non-JSON output with a non-zero exit, no added map", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan <path>", stderr: "" };
      return { exitCode: 1, stdout: "found 1 secret: AWS_SECRET_ACCESS_KEY\nin config.py", stderr: "" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {} });
    expect(result.available).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.warning).toBe("scan output was not readable (exit 1)");
  });

  it("with an added map, scans only those files via --include", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_cmd, args) => {
      calls.push(args);
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return { exitCode: 0, stdout: JSON.stringify({ data: { complete: true, selected_files: 1, findings: [], omitted_findings: 0, diagnostics: [] } }), stderr: "" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added: { "a.ts": [[1, 5]] } });
    expect(result).toEqual({ available: true, blocked: false, summary: "no secrets found" });
    expect(calls[1]).toEqual(["secrets", "scan", "--json", "--include", "a.ts"]);
  });

  it("reports nothing to scan when the added map has no files", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      throw new Error("should not run the scan");
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added: {} });
    expect(result).toEqual({ available: true, blocked: false, summary: "nothing to scan" });
  });

  it("blocks only a finding whose line sits inside the added range", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          data: {
            complete: true,
            selected_files: 1,
            findings: [{ path: "a.ts", line: 50, name: "GitHub Token" }],
            omitted_findings: 0,
            diagnostics: [],
          },
        }),
        stderr: "",
      };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added: { "a.ts": [[1, 5]] } });
    expect(result).toEqual({ available: true, blocked: false, summary: "no secrets found" });
  });

  it("blocks with a clear reason, naming what and where, never a value", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          data: {
            complete: true,
            selected_files: 1,
            findings: [{ path: "a.ts", line: 5, name: "GitHub Token" }],
            omitted_findings: 0,
            diagnostics: [],
          },
        }),
        stderr: "",
      };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added: { "a.ts": [[1, 5]] } });
    expect(result.blocked).toBe(true);
    expect(result.summary).toBe("1 secret(s): GitHub Token in a.ts:5");
  });

  const scanProblemCases: Array<[string, unknown, number]> = [
    [
      "an unreadable file",
      { complete: true, selected_files: 1, findings: [], omitted_findings: 0, diagnostics: [{ path: "b.bin", code: "not_utf8", skipped: false }] },
      0,
    ],
    [
      "omitted findings",
      { complete: true, selected_files: 1, findings: [], omitted_findings: 2, diagnostics: [] },
      0,
    ],
    [
      "fewer files selected than asked",
      { complete: true, selected_files: 0, findings: [], omitted_findings: 0, diagnostics: [] },
      0,
    ],
    [
      "an incomplete result",
      { complete: false, selected_files: 1, findings: [], omitted_findings: 0, diagnostics: [] },
      0,
    ],
  ];

  it.each(scanProblemCases)("warns, but does not block, on %s", async (_label, data, exitCode) => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return { exitCode, stdout: JSON.stringify({ data }), stderr: "" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added: { "a.ts": [[1, 5]] } });
    expect(result.blocked).toBe(false);
    expect(result.warning).toBeTruthy();
  });

  it("warns, but does not block, when output is not JSON with a non-zero exit", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return { exitCode: 1, stdout: "not json at all", stderr: "" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {} });
    expect(result.available).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.warning).toBe("scan output was not readable (exit 1)");
  });

  it("scans an added map larger than one batch in batches of 200, and still blocks on the last file", async () => {
    const added: Record<string, Array<[number, number]>> = {};
    for (let i = 0; i < 201; i++) added[`file${i}.ts`] = [[1, 5]];
    const calls: string[][] = [];
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      calls.push(args);
      const isLastBatch = args.includes("file200.ts");
      if (isLastBatch) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            data: {
              complete: true,
              selected_files: 1,
              findings: [{ path: "file200.ts", line: 2, name: "GitHub Token" }],
              omitted_findings: 0,
              diagnostics: [],
            },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ data: { complete: true, selected_files: 200, findings: [], omitted_findings: 0, diagnostics: [] } }), stderr: "" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added });
    expect(calls.length).toBe(2);
    expect(result.blocked).toBe(true);
    expect(result.summary).toBe("1 secret(s): GitHub Token in file200.ts:2");
  });

  it("keeps an earlier batch's finding even when a later batch cannot run", async () => {
    const added: Record<string, Array<[number, number]>> = { "a.ts": [[1, 5]], "b.ts": [[1, 5]] };
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      if (args.includes("a.ts")) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            data: { complete: true, selected_files: 1, findings: [{ path: "a.ts", line: 3, name: "GitHub Token" }], omitted_findings: 0, diagnostics: [] },
          }),
          stderr: "",
        };
      }
      return { exitCode: null, stdout: "", stderr: "", spawnError: "ENOENT" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added });
    expect(result.available).toBe(true);
    expect(result.blocked).toBe(true);
    expect(result.summary).toBe("1 secret(s): GitHub Token in a.ts:3");
  });

  it("warns (not unavailable) when some batches run clean and one batch cannot run at all", async () => {
    const added: Record<string, Array<[number, number]>> = { "a.ts": [[1, 5]], "b.ts": [[1, 5]] };
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      if (args.includes("a.ts")) {
        return { exitCode: 0, stdout: JSON.stringify({ data: { complete: true, selected_files: 1, findings: [], omitted_findings: 0, diagnostics: [] } }), stderr: "" };
      }
      return { exitCode: null, stdout: "", stderr: "", spawnError: "ENOENT" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added });
    expect(result.available).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.warning).toBeTruthy();
  });

  it("stays unavailable when no batch could run at all", async () => {
    const added: Record<string, Array<[number, number]>> = { "a.ts": [[1, 5]] };
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return { exitCode: null, stdout: "", stderr: "", spawnError: "ENOENT" };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added });
    expect(result.available).toBe(false);
    expect(result.blocked).toBe(false);
  });

  it("a finding on an added line still blocks even alongside a scan problem", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--help")) return { exitCode: 0, stdout: "usage: secrets scan [--json] <path>", stderr: "" };
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          data: {
            complete: false,
            selected_files: 1,
            findings: [{ path: "a.ts", line: 3, name: "GitHub Token" }],
            omitted_findings: 1,
            diagnostics: [{ path: "b.bin", code: "not_utf8", skipped: false }],
          },
        }),
        stderr: "",
      };
    };
    const result = await runSecretsScan("/wt", { exec, env: {}, added: { "a.ts": [[1, 5]] } });
    expect(result.blocked).toBe(true);
    expect(result.summary).toBe("1 secret(s): GitHub Token in a.ts:3");
    expect(result.warning).toBeUndefined();
  });
});
