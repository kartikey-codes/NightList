import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PyExitError,
  PyOutputError,
  PySpawnError,
  PyTimeoutError,
  PyUsageError,
  parseJsonOutput,
  runPy,
} from "../../orchestrator/py.ts";

let dir: string;
const python = process.env.NIGHTLIST_PYTHON || "python3";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "nightlist-py-"));
  const pkg = join(dir, "nightlist");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "__init__.py"), "");
  writeFileSync(
    join(pkg, "echo.py"),
    "import json, os, sys\nprint(json.dumps({'ok': True, 'args': sys.argv[1:], 'env': os.environ.get('PY_TEST_VAR')}))\n",
  );
  writeFileSync(join(pkg, "noisy.py"), "print('warning: something')\nprint('{\"ok\": true}')\n");
  writeFileSync(join(pkg, "plain.py"), "print('not json at all')\n");
  writeFileSync(join(pkg, "silent.py"), "");
  writeFileSync(join(pkg, "fail.py"), "import json, sys\nprint(json.dumps({'ok': False, 'error': 'bad thing'}))\nsys.exit(3)\n");
  writeFileSync(join(pkg, "crash.py"), "raise RuntimeError('boom')\n");
  writeFileSync(join(pkg, "sleepy.py"), "import time\ntime.sleep(30)\n");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("parseJsonOutput", () => {
  it("parses whole output, the last line, or gives up", () => {
    expect(parseJsonOutput(' {"a": 1}\n')).toEqual({ a: 1 });
    expect(parseJsonOutput('noise\n{"a": 2}')).toEqual({ a: 2 });
    expect(parseJsonOutput("noise\nmore")).toBeUndefined();
    expect(parseJsonOutput("   ")).toBeUndefined();
  });
});

describe("runPy", () => {
  it("runs a module and returns its JSON", async () => {
    const out = await runPy<{ args: string[]; env: string }>("echo", ["a", "b"], {
      python,
      cwd: dir,
      env: { PY_TEST_VAR: "yes" },
    });
    expect(out.args).toEqual(["a", "b"]);
    expect(out.env).toBe("yes");
  });

  it("uses $NIGHTLIST_PYTHON and defaults for args", async () => {
    const previous = process.env.NIGHTLIST_PYTHON;
    process.env.NIGHTLIST_PYTHON = python;
    try {
      expect(await runPy("echo", undefined, { cwd: dir })).toMatchObject({ ok: true, args: [] });
    } finally {
      if (previous === undefined) delete process.env.NIGHTLIST_PYTHON;
      else process.env.NIGHTLIST_PYTHON = previous;
    }
  });

  it("falls back to python3 when there is no venv", async () => {
    const previous = process.env.NIGHTLIST_PYTHON;
    delete process.env.NIGHTLIST_PYTHON;
    try {
      expect(await runPy("echo", [], { cwd: dir })).toMatchObject({ ok: true });
    } finally {
      if (previous !== undefined) process.env.NIGHTLIST_PYTHON = previous;
    }
  });

  it("tolerates noise before the JSON line", async () => {
    expect(await runPy("noisy", [], { python, cwd: dir })).toEqual({ ok: true });
  });

  it("rejects invalid command names", async () => {
    await expect(runPy("../evil", [], { python, cwd: dir })).rejects.toBeInstanceOf(PyUsageError);
    await expect(runPy("a b", [], { python, cwd: dir })).rejects.toBeInstanceOf(PyUsageError);
  });

  it("throws PyOutputError when stdout is not JSON", async () => {
    await expect(runPy("plain", [], { python, cwd: dir })).rejects.toBeInstanceOf(PyOutputError);
    await expect(runPy("silent", [], { python, cwd: dir })).rejects.toBeInstanceOf(PyOutputError);
  });

  it("throws PyExitError carrying the printed JSON", async () => {
    const error = await runPy("fail", [], { python, cwd: dir }).catch((e) => e);
    expect(error).toBeInstanceOf(PyExitError);
    expect(error.exitCode).toBe(3);
    expect(error.output).toEqual({ ok: false, error: "bad thing" });
    expect(error.message).toContain("bad thing");
    expect(error.name).toBe("PyExitError");
  });

  it("throws PyExitError with stderr for a crash", async () => {
    const error = await runPy("crash", [], { python, cwd: dir }).catch((e) => e);
    expect(error).toBeInstanceOf(PyExitError);
    expect(error.stderr).toContain("boom");
    expect(error.message).toContain("boom");
  });

  it("throws PyExitError for a missing module", async () => {
    await expect(runPy("does_not_exist", [], { python, cwd: dir })).rejects.toBeInstanceOf(PyExitError);
  });

  it("throws PyTimeoutError when python runs too long", async () => {
    const error = await runPy("sleepy", [], { python, cwd: dir, timeoutMs: 300 }).catch((e) => e);
    expect(error).toBeInstanceOf(PyTimeoutError);
    expect(error.timeoutMs).toBe(300);
  });

  it("throws PySpawnError when the interpreter is missing", async () => {
    const error = await runPy("echo", [], { python: join(dir, "no-such-python"), cwd: dir }).catch((e) => e);
    expect(error).toBeInstanceOf(PySpawnError);
    expect(error.command).toBe("echo");
  });
});
