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
import type { CommitInfo, SonarIssue, Task } from "./types.ts";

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
  retries?: number;
  provider?: string;
  fellBack?: boolean;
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
  fallbackProfile?: string;
  fallbackModel?: string;
  tirionLaunches?: number;
  /** Set by the night run when the nightly usage cap is reached: skip the normal attempts, run the fallback profile directly. */
  forceFallback?: boolean;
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

/** The brief Tirion gets for a task: short, reads like a note from a careful senior dev. */
export function renderTaskMd(
  task: Pick<Task, "id" | "repo" | "title" | "details" | "source" | "rule" | "file" | "line">,
): string {
  const lines = [
    `# Task ${task.id}`,
    "",
    `Repo: ${task.repo}`,
    `Title: ${task.title}`,
    "",
    "## What to do",
    "",
    task.details || task.title,
    "",
  ];
  if (task.source === "sonar") {
    lines.push(
      `This came from a SonarQube finding: ${task.rule ?? "?"} at ${task.file ?? "?"}:${task.line ?? "?"}.`,
      "Fix that finding the way the rule's description recommends; don't touch unrelated code.",
      "",
    );
  }
  lines.push(
    "## How to work",
    "",
    "- First read README, AGENTS.md / CONTRIBUTING.md if present, and look at how similar code in",
    "  this repo is written; follow its conventions (language, style, test framework, layout).",
    "- Make the smallest focused change that does the task: no drive-by refactors, no new",
    "  dependencies unless the task needs one.",
    "- Add or update tests next to the existing ones and run the repo's own test command. If the",
    "  repo has no tests, say so in your summary.",
    "- Never touch secrets, .env files, keys or CI secrets.",
    "- Never run git commit, git push or open a pull request: the night crew does that.",
    "",
    "## End with",
    "",
    "A short summary: what you changed, which files, how you tested it, and anything left for a",
    "human.",
    "",
  );
  return lines.join("\n");
}

export function taskDir(runsDir: string, taskId: string): string {
  return join(runsDir, "tasks", taskId);
}

export function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

export const defaultExec: ExecFn = (command, args, options) =>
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

  const isRetryableError = reported && (
    reported.toLowerCase().includes("claude code stopped before it answered") ||
    (reported.toLowerCase().includes("stream") && (reported.toLowerCase().includes("disconnect") || reported.toLowerCase().includes("dropped")))
  );
  if (run.spawnError) return { ...base, ok: false, kind: "failed", error: `could not start tirion: ${run.spawnError}` };
  if (run.exitCode === 75 || isRetryableError) {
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
  const continueMd = join(dir, "continue.md");
  const resultPath = join(dir, "tirion.json");
  writeAtomic(taskMd, renderTaskMd(task));
  writeAtomic(continueMd, "The connection dropped. Continue the task exactly where you stopped: check git status and the files you already changed, finish what is missing, run the tests, end with the short summary. Do not redo finished work. Do not commit or push.");

  const baseArgs = [
    "--format",
    "result-json",
    "--prompt-permission-mode",
    "fail-on-ask",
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
  const history: any[] = [];

  const fallbackProfile = deps.fallbackProfile ?? process.env.TIRION_FALLBACK_PROFILE ?? "gemini";
  if (deps.forceFallback && fallbackProfile) {
    const fallbackModel = deps.fallbackModel ?? process.env.TIRION_FALLBACK_MODEL ?? "gemini-pro-latest";
    const fbArgs = [
      "--prompt", `@${taskMd}`,
      "--session-id", `nl-${task.id}-gemini`,
      "--build-provider-profile", fallbackProfile,
      "--build-base-model", fallbackModel,
      ...baseArgs,
    ];
    const fbRun = await exec(command, fbArgs, { env, timeoutMs: (deps.timeoutSeconds + 120) * 1000 });
    if (deps.tirionLaunches !== undefined) deps.tirionLaunches++;
    const fbResult = interpretTirion(fbRun, resultPath);
    history.push({
      task_id: task.id,
      attempt: 1,
      fallback: true,
      forced: true,
      finished_at: new Date().toISOString(),
      kind: fbResult.kind,
      exit_code: fbRun.exitCode,
      error: fbResult.error ?? null,
      result: parseJsonOutput(fbRun.stdout) ?? null,
      stderr_tail: fbRun.stderr.trim().split("\n").slice(-20).join("\n"),
    });
    writeAtomic(resultPath, JSON.stringify(history, null, 2));
    fbResult.retries = 0;
    fbResult.provider = fallbackProfile;
    fbResult.fellBack = true;
    return fbResult;
  }

  let result: BuildResult | undefined;
  let attemptsUsed = 0;

  for (let attempt = 1; attempt <= maxTries; attempt++) {
    attemptsUsed = attempt;
    const isResume = attempt > 1;
    const promptArg = isResume ? `@${continueMd}` : `@${taskMd}`;
    const args = ["--prompt", promptArg, "--session-id", `nl-${task.id}`, "--resume-existing", ...baseArgs];
    
    const run = await exec(command, args, { env, timeoutMs: (deps.timeoutSeconds + 120) * 1000 });
    if (deps.tirionLaunches !== undefined) deps.tirionLaunches++;
    result = interpretTirion(run, resultPath);
    
    history.push({
      task_id: task.id,
      attempt,
      finished_at: new Date().toISOString(),
      kind: result.kind,
      exit_code: run.exitCode,
      error: result.error ?? null,
      result: parseJsonOutput(run.stdout) ?? null,
      stderr_tail: run.stderr.trim().split("\n").slice(-20).join("\n"),
    });
    writeAtomic(resultPath, JSON.stringify(history, null, 2));

    if (result.kind !== "retryable" || attempt === maxTries) break;
    await sleep(deps.retryDelayMs ?? 30_000);
  }

  result!.retries = attemptsUsed - 1;

  if (!result!.ok && fallbackProfile) {
    const errorText = (result!.error || "").toLowerCase();
    const isUsageLimit = ["usage limit", "rate limit", "limit reached", "429", "quota"].some(s => errorText.includes(s));
    
    if (isUsageLimit || result!.kind === "retryable") {
      const fallbackModel = deps.fallbackModel ?? process.env.TIRION_FALLBACK_MODEL ?? "gemini-pro-latest";
      const fbArgs = [
        "--prompt", `@${taskMd}`,
        "--session-id", `nl-${task.id}-gemini`,
        "--build-provider-profile", fallbackProfile,
        "--build-base-model", fallbackModel,
        ...baseArgs
      ];
      
      const fbRun = await exec(command, fbArgs, { env, timeoutMs: (deps.timeoutSeconds + 120) * 1000 });
      if (deps.tirionLaunches !== undefined) deps.tirionLaunches++;
      const fbResult = interpretTirion(fbRun, resultPath);
      
      history.push({
        task_id: task.id,
        attempt: attemptsUsed + 1,
        fallback: true,
        finished_at: new Date().toISOString(),
        kind: fbResult.kind,
        exit_code: fbRun.exitCode,
        error: fbResult.error ?? null,
        result: parseJsonOutput(fbRun.stdout) ?? null,
        stderr_tail: fbRun.stderr.trim().split("\n").slice(-20).join("\n"),
      });
      writeAtomic(resultPath, JSON.stringify(history, null, 2));
      
      fbResult.retries = attemptsUsed - 1;
      fbResult.provider = fallbackProfile;
      fbResult.fellBack = true;
      return fbResult;
    }
  }

  return result as BuildResult;
}

/** The prompt sent back to Tirion's existing session for a SonarQube fix round; also saved as
 * runs/tasks/<id>/sonar-round-<n>.md so a human can see exactly what was sent. */
export function renderSonarFixPrompt(findings: readonly SonarIssue[]): string {
  return [
    "Fix exactly these SonarQube findings, keep the change small, run the tests, do not commit or push.",
    "",
    ...findings.map((f) => `- ${f.rule} (${f.severity}) ${f.file}:${f.line ?? "?"} \u2014 ${f.message}`),
  ].join("\n");
}

/**
 * Resume the Builder's Tirion session (`nl-<task id>`) with a SonarQube fix round: write
 * runs/tasks/<id>/sonar-round-<n>.md and run Tirion against it with `--resume-existing`.
 */
export async function runSonarFix(
  task: Task,
  worktreePath: string,
  deps: BuilderDeps,
  findings: readonly SonarIssue[],
  round: number,
): Promise<BuildResult> {
  const root = deps.root ?? repoRoot;
  const worktree = resolve(root, worktreePath);
  const dir = taskDir(resolve(root, deps.runsDir), task.id);
  mkdirSync(dir, { recursive: true });
  const roundPath = join(dir, `sonar-round-${round}.md`);
  writeAtomic(roundPath, renderSonarFixPrompt(findings));

  const exec = deps.exec ?? defaultExec;
  const command = deps.tirionBin ?? process.env.TIRION_BIN ?? "tirion";
  const env = minimalEnv(deps.sourceEnv);
  const args = [
    "--prompt",
    `@${roundPath}`,
    "--session-id",
    `nl-${task.id}`,
    "--resume-existing",
    "--format",
    "result-json",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--cd",
    worktree,
    "--timeout",
    String(deps.timeoutSeconds),
  ];
  const run = await exec(command, args, { env, timeoutMs: (deps.timeoutSeconds + 120) * 1000 });
  if (deps.tirionLaunches !== undefined) deps.tirionLaunches++;
  return interpretTirion(run, join(dir, "tirion.json"));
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
