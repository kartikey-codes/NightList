// Bridge to the Python half of NightList: runs `python -m nightlist.<cmd> ...args` and parses the
// JSON it prints on stdout. Every failure is a typed PyError subclass so callers can tell a
// missing interpreter from a crash, a timeout, or output that is not JSON.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface PyOptions {
  /** Interpreter. Defaults to $NIGHTLIST_PYTHON, then ./.venv/bin/python, then python3. */
  python?: string;
  /** Working directory (the repo root, where `nightlist/` lives). Defaults to process.cwd(). */
  cwd?: string;
  /** Kill the process after this many milliseconds. Default 60 000. */
  timeoutMs?: number;
  /** Extra environment variables, merged over process.env. */
  env?: Record<string, string>;
}

// Plain fields instead of constructor parameter properties: `node orchestrator/main.ts` strips types
// only, and parameter properties need a transform.
export class PyError extends Error {
  readonly command: string;
  readonly args: readonly string[];
  constructor(message: string, command: string, args: readonly string[]) {
    super(message);
    this.name = new.target.name;
    this.command = command;
    this.args = args;
  }
}

/** The command name is not a valid module path under `nightlist.`. */
export class PyUsageError extends PyError {}

/** The interpreter could not be started (not installed, bad cwd, ...). */
export class PySpawnError extends PyError {
  readonly original: Error;
  constructor(command: string, args: readonly string[], original: Error) {
    super(`cannot start python for ${command}: ${original.message}`, command, args);
    this.original = original;
  }
}

export class PyTimeoutError extends PyError {
  readonly timeoutMs: number;
  constructor(command: string, args: readonly string[], timeoutMs: number) {
    super(`python ${command} timed out after ${timeoutMs} ms`, command, args);
    this.timeoutMs = timeoutMs;
  }
}

/** Python exited non-zero. `output` holds the JSON it printed, if any (our CLIs print {ok:false,error}). */
export class PyExitError extends PyError {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly output: unknown;
  constructor(command: string, args: readonly string[], exitCode: number | null, stderr: string, output: unknown) {
    super(`python ${command} exited with code ${exitCode}: ${describe(stderr, output)}`, command, args);
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.output = output;
  }
}

/** Python exited 0 but stdout was not JSON. */
export class PyOutputError extends PyError {
  readonly stdout: string;
  constructor(command: string, args: readonly string[], stdout: string) {
    super(`python ${command} printed output that is not JSON: ${stdout.slice(0, 200)}`, command, args);
    this.stdout = stdout;
  }
}

const COMMAND_PATTERN = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*$/;

function describe(stderr: string, output: unknown): string {
  if (output && typeof output === "object" && "error" in output) return String((output as { error: unknown }).error);
  return stderr.trim().split("\n").pop() || "no error output";
}

function resolvePython(options: PyOptions): string {
  if (options.python) return options.python;
  if (process.env.NIGHTLIST_PYTHON) return process.env.NIGHTLIST_PYTHON;
  const venv = join(options.cwd ?? process.cwd(), ".venv", "bin", "python");
  return existsSync(venv) ? venv : "python3";
}

/** Parse stdout as JSON; tolerate noise before the final JSON line. Returns undefined if neither works. */
export function parseJsonOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    const last = text.split("\n").pop() ?? "";
    try {
      return JSON.parse(last);
    } catch {
      return undefined;
    }
  }
}

/**
 * Run `python -m nightlist.<command> ...args` and return the parsed JSON from stdout.
 * `command` is a module name such as "state" or "sonar.gate".
 */
export function runPy<T = unknown>(
  command: string,
  args: readonly string[] = [],
  options: PyOptions = {},
): Promise<T> {
  if (!COMMAND_PATTERN.test(command)) {
    return Promise.reject(new PyUsageError(`invalid python command name: ${JSON.stringify(command)}`, command, args));
  }
  const timeoutMs = options.timeoutMs ?? 60_000;
  const argv = ["-m", `nightlist.${command}`, ...args];
  return new Promise<T>((resolve, reject) => {
    execFile(
      resolvePython(options),
      argv,
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as NodeJS.ErrnoException & { killed?: boolean };
          if (failure.killed) return reject(new PyTimeoutError(command, args, timeoutMs));
          if (typeof failure.code === "string") return reject(new PySpawnError(command, args, error));
          const exitCode = typeof failure.code === "number" ? failure.code : null;
          return reject(new PyExitError(command, args, exitCode, stderr, parseJsonOutput(stdout)));
        }
        const parsed = parseJsonOutput(stdout);
        if (parsed === undefined) return reject(new PyOutputError(command, args, stdout));
        resolve(parsed as T);
      },
    );
  });
}
