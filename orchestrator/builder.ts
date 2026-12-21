// The Builder: runs Tirion headless in a task's worktree and commits what it changed.
//
//   tirion --prompt @task.md --format result-json --prompt-permission-mode fail-on-ask \
//          --session-id nl-<task id> --resume-existing --cd <worktree> --timeout <seconds>
//
// `--session-id` + `--resume-existing` mean a killed build picks its Tirion session back up.
import { execFile } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { repoRoot } from "./config.ts";
import { parseJsonOutput } from "./py.ts";
import type { CommitInfo, Task } from "./types.ts";

export interface ExecResult {
  /** null when the process could not start or was killed by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Set when the process could not be started. */
  spawnError?: string;
}

export type ExecFn = (
  command: string,
  args: string[],
  options: { env: Record<string, string>; cwd?: string; timeoutMs: number },
) => Promise<ExecResult>;

export type BuildKind = "ok" | "retryable" | "timeout" | "failed";

export interface BuildResult {
  ok: boolean;
  kind: BuildKind;
  exitCode: number | null;
  status: string;
  finalText: string;
  sessionId: string;
  usage: unknown;
  error?: string;
  resultPath: string;
}

export interface BuilderDeps {
  /** Folder for runs/tasks/<id>/ (task.md and tirion.json). Relative paths are taken from `root`. */
  runsDir: string;
  /** Base for relative paths. Defaults to the NightList repo root, never the process cwd. */
  root?: string;
  timeoutSeconds: number;
  /** The tirion binary. Defaults to $TIRION_BIN, then `tirion`. */
  tirionBin?: string;
  /** Environment to pick the minimal env from. Defaults to process.env. */
  sourceEnv?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  /** Tries again on exit 75 (provider unreachable). Default 2 retries. */
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Env prefixes a model provider might need. Everything else (Telegram, GitHub, Sonar tokens) stays out. */
const PROVIDER_PREFIXES = [
  "TIRION_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "AZURE_",
  "MISTRAL_",
  "GROQ_",
  "OPENROUTER_",
  "DEEPSEEK_",
  "XAI_",
  "AWS_",
  "XDG_",
];
const BASE_VARS = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];

/** PATH, HOME and provider variables only. */
export function minimalEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === "") continue;
    if (BASE_VARS.includes(key) || PROVIDER_PREFIXES.some((prefix) => key.startsWith(prefix))) env[key] = value;
  }
  return env;
}

export function renderTaskMd(task: Pick<Task, "id" | "repo" | "title" | "details">): string {
  return [
    `# Task ${task.id}`,
    "",
    `Repo: ${task.repo}`,
    `Title: ${task.title}`,
    "",
    "## What to do",
    "",
    task.details || task.title,
    "",
    "## Rules",
    "",
    "- Make a small, focused change that does what the task asks and nothing more.",
    "- If the repo has tests, add or adjust tests for your change and run them.",
    "- Do not read, print, create or change secrets, tokens or .env files.",
    "- Do not run git commit, git push or open a pull request: the night crew does that.",
    "- End with a short plain-text summary of what you changed and why.",
    "",
  ].join("\n");
}

export function taskDir(runsDir: string, taskId: string): string {
  return join(runsDir, "tasks", taskId);
}

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

const defaultExec: ExecFn = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { env: options.env, cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) return resolve({ exitCode: 0, stdout, stderr });
        const failure = error as NodeJS.ErrnoException;
        if (typeof failure.code === "string") {
          return resolve({ exitCode: null, stdout, stderr, spawnError: failure.message });
        }
        resolve({ exitCode: typeof failure.code === "number" ? failure.code : null, stdout, stderr });
      },
    );
  });

const FAILED_WORDS = /fail|error|cancel|denied|timeout|abort/i;

function pickString(...values: unknown[]): string {
  for (const value of values) if (typeof value === "string" && value) return value;
  return "";
}

function field(object: unknown, key: string): unknown {
  return object && typeof object === "object" ? (object as Record<string, unknown>)[key] : undefined;
}

/** Turn one Tirion process result into a BuildResult. Exit 75 is retryable, 143 a timeout. */
export function interpretTirion(run: ExecResult, resultPath: string): BuildResult {
  const parsed = parseJsonOutput(run.stdout);
  const outcome = field(parsed, "outcome");
  const status = pickString(field(outcome, "status"), field(parsed, "status"));
  const finalText = pickString(
    field(parsed, "final_text"),
    field(outcome, "final_text"),
    field(parsed, "answer"),
    field(parsed, "output"),
  );
  const sessionId = pickString(field(parsed, "session_id"), field(outcome, "session_id"));
  const base = { exitCode: run.exitCode, status, finalText, sessionId, usage: field(parsed, "usage"), resultPath };
  const reported = pickString(field(parsed, "error"), run.spawnError, run.stderr.trim().split("\n").pop());

  if (run.spawnError) return { ...base, ok: false, kind: "failed", error: `could not start tirion: ${run.spawnError}` };
  if (run.exitCode === 75) {
    return { ...base, ok: false, kind: "retryable", error: reported || "provider unreachable (exit 75)" };
  }
  if (run.exitCode === 143) return { ...base, ok: false, kind: "timeout", error: reported || "tirion timed out (exit 143)" };
  if (run.exitCode === 0 && parsed !== undefined && !FAILED_WORDS.test(status)) return { ...base, ok: true, kind: "ok" };
  const why = run.exitCode === 0 ? `tirion reported ${status || "no result"}` : `tirion exited with ${run.exitCode}`;
  return { ...base, ok: false, kind: "failed", error: reported ? `${why}: ${reported}` : why };
}

/** Write task.md, run Tirion (retrying exit 75), save runs/tasks/<id>/tirion.json. */
export async function runTirion(task: Task, worktreePath: string, deps: BuilderDeps): Promise<BuildResult> {
  // Tirion runs with --cd <worktree>, so every path it is given must be absolute.
  const root = deps.root ?? repoRoot;
  const worktree = resolve(root, worktreePath);
  const dir = taskDir(resolve(root, deps.runsDir), task.id);
  mkdirSync(dir, { recursive: true });
  const taskMd = join(dir, "task.md");
  const resultPath = join(dir, "tirion.json");
  writeAtomic(taskMd, renderTaskMd(task));

  const args = [
    "--prompt",
    `@${taskMd}`,
    "--format",
    "result-json",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--session-id",
    `nl-${task.id}`,
    "--resume-existing",
    "--cd",
    worktree,
    "--timeout",
    String(deps.timeoutSeconds),
  ];
  const exec = deps.exec ?? defaultExec;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const command = deps.tirionBin ?? process.env.TIRION_BIN ?? "tirion";
  const env = minimalEnv(deps.sourceEnv);
  const maxTries = (deps.retries ?? 2) + 1;

  let result: BuildResult | undefined;
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    // Tirion enforces --timeout itself; the process timeout is only a backstop for a hung binary.
    const run = await exec(command, args, { env, timeoutMs: (deps.timeoutSeconds + 120) * 1000 });
    result = interpretTirion(run, resultPath);
    writeAtomic(
      resultPath,
      JSON.stringify(
        {
          task_id: task.id,
          attempt,
          finished_at: new Date().toISOString(),
          kind: result.kind,
          exit_code: run.exitCode,
          error: result.error ?? null,
          result: parseJsonOutput(run.stdout) ?? null,
          stderr_tail: run.stderr.trim().split("\n").slice(-20).join("\n"),
        },
        null,
        2,
      ),
    );
    if (result.kind !== "retryable" || attempt === maxTries) break;
    await sleep(deps.retryDelayMs ?? 30_000);
  }
  return result as BuildResult;
}

export function commitMessage(task: Pick<Task, "id" | "title">): string {
  return `nightlist(${task.id}): ${task.title}`;
}

/** Commit the worktree changes in the TARGET repo (this is the crew's commit, not one in this repo). */
export function commitBuild(
  task: Task,
  worktree: string,
  commit: (worktree: string, message: string, base?: string) => Promise<CommitInfo>,
): Promise<CommitInfo> {
  return commit(worktree, commitMessage(task), task.base);
}
