// Guardrail logic: wired into orchestrator/agents.ts (builderStep, gatekeeperStep) and night.ts.
import type { ExecFn, ExecResult } from "./builder.ts";
import { defaultExec, minimalEnv } from "./builder.ts";

/** Paths the Builder must never leave changed: secrets, .env files and git metadata. */
const PROTECTED_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\..+)?$/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)secrets?(\.[a-z0-9]+)?$/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)id_rsa[^/]*$/i,
];

export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATTERNS.some((re) => re.test(path));
}

export function protectedPaths(paths: readonly string[]): string[] {
  return paths.filter(isProtectedPath);
}

export interface SecretsScanResult {
  /** False when `tirion secrets scan` could not be run at all. */
  available: boolean;
  /** True when a finding sits on a line the task added. */
  blocked: boolean;
  summary: string;
  /** Set when the scan itself had a problem (unreadable file, omitted findings, incomplete
   * result, non-JSON output with a non-zero exit, ...): never blocks on its own. */
  warning?: string;
}

export interface SecretsScanOptions {
  exec?: ExecFn;
  tirionBin?: string;
  env?: Record<string, string>;
  helpTimeoutMs?: number;
  timeoutMs?: number;
  /** Line ranges (1-based, inclusive) each file gained in the task's diff. When given, the scan
   * is limited to these files (`--include`, in batches of `SCAN_BATCH_SIZE`) and only findings
   * inside them can block. */
  added?: Record<string, Array<[number, number]>>;
}

interface ScanFinding {
  path: string;
  line: number;
  name: string;
}

interface ScanDiagnostic {
  path: string;
  code: string;
  skipped: boolean;
}

interface ScanData {
  complete?: boolean;
  selected_files?: number;
  findings?: ScanFinding[];
  omitted_findings?: number;
  diagnostics?: ScanDiagnostic[];
}

/** Escapes glob metacharacters so a literal path is safe inside `--include`. */
function escapeGlob(path: string): string {
  return path.replace(/[*?[\]\\]/g, (ch) => `\\${ch}`);
}

function parseScanJson(stdout: string): { data: ScanData } | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && parsed.data && typeof parsed.data === "object") {
      return parsed as { data: ScanData };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function lineIsAdded(added: Record<string, Array<[number, number]>> | undefined, path: string, line: number): boolean {
  if (!added) return true;
  const ranges = added[path];
  if (!ranges) return false;
  return ranges.some(([start, end]) => line >= start && line <= end);
}

const SCAN_BATCH_SIZE = 200;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

interface BatchOutcome {
  /** Set when the batch's process itself could not be run at all: stops everything. */
  unavailable?: boolean;
  blocking: ScanFinding[];
  warnings: string[];
}

/** Runs one `secrets scan` call, either over the whole worktree or over one batch of included
 * files, and reduces its result (or non-JSON/non-zero-exit output) to blocking findings and warnings. */
async function runOneScan(
  exec: ExecFn,
  command: string,
  env: Record<string, string>,
  worktree: string,
  timeoutMs: number,
  supportsJson: boolean,
  files: string[] | undefined,
  added: Record<string, Array<[number, number]>> | undefined,
): Promise<BatchOutcome> {
  const args = ["secrets", "scan", ...(supportsJson ? ["--json"] : [])];
  if (files) {
    for (const file of files) args.push("--include", escapeGlob(file));
  } else {
    args.push(worktree);
  }

  const run = await exec(command, args, { env, cwd: worktree, timeoutMs });
  if (run.spawnError || run.exitCode === null) {
    return { unavailable: true, blocking: [], warnings: [] };
  }

  const parsed = parseScanJson(run.stdout);
  if (!parsed) {
    if (run.exitCode === 0) return { blocking: [], warnings: [] };
    return { blocking: [], warnings: [`scan output was not readable (exit ${run.exitCode})`] };
  }

  const data = parsed.data;
  const findings = data.findings ?? [];
  const blocking = findings.filter((f) => lineIsAdded(added, f.path, f.line));

  const warnings: string[] = [];
  for (const diag of data.diagnostics ?? []) {
    if (diag.skipped === false && diag.code !== "unsupported_text_encoding") {
      warnings.push(`could not scan ${diag.path} (${diag.code})`);
    }
  }
  const omitted = data.omitted_findings ?? 0;
  if (omitted > 0) warnings.push(`${omitted} finding(s) omitted`);
  if (files && (data.selected_files ?? 0) < files.length) {
    warnings.push(`only ${data.selected_files ?? 0} of ${files.length} file(s) were scanned`);
  }
  if (data.complete === false) warnings.push("scan result incomplete");

  return { blocking, warnings };
}

/** Runs `tirion secrets scan` over a worktree. Checks --help first to learn its flags. With
 * `added`, scans its files in batches of `SCAN_BATCH_SIZE` and combines every batch's result. */
export async function runSecretsScan(worktree: string, options: SecretsScanOptions = {}): Promise<SecretsScanResult> {
  const exec = options.exec ?? defaultExec;
  const command = options.tirionBin ?? process.env.TIRION_BIN ?? "tirion";
  const env = options.env ?? minimalEnv();
  let help: ExecResult;
  try {
    help = await exec(command, ["secrets", "scan", "--help"], { env, cwd: worktree, timeoutMs: options.helpTimeoutMs ?? 15_000 });
  } catch {
    return { available: false, blocked: false, summary: "secrets scan unavailable" };
  }
  if (help.spawnError || help.exitCode === null || help.exitCode !== 0) {
    return { available: false, blocked: false, summary: "secrets scan unavailable" };
  }
  const supportsJson = /--json/.test(help.stdout);
  const timeoutMs = options.timeoutMs ?? 120_000;

  let batches: Array<string[] | undefined>;
  if (options.added) {
    const files = Object.keys(options.added);
    if (files.length === 0) {
      return { available: true, blocked: false, summary: "nothing to scan" };
    }
    batches = chunk(files, SCAN_BATCH_SIZE);
  } else {
    batches = [undefined];
  }

  const blocking: ScanFinding[] = [];
  const warnings: string[] = [];
  let ranBatches = 0;
  for (const batch of batches) {
    const outcome = await runOneScan(exec, command, env, worktree, timeoutMs, supportsJson, batch, options.added);
    if (outcome.unavailable) {
      warnings.push("a batch of the secrets scan could not run");
      continue;
    }
    ranBatches += 1;
    blocking.push(...outcome.blocking);
    warnings.push(...outcome.warnings);
  }

  if (blocking.length > 0) {
    const first = blocking[0];
    const summary = `${blocking.length} secret(s): ${first.name} in ${first.path}:${first.line}`;
    return { available: true, blocked: true, summary };
  }

  if (ranBatches === 0) {
    return { available: false, blocked: false, summary: "secrets scan unavailable" };
  }

  if (warnings.length > 0) {
    return { available: true, blocked: false, summary: "no secrets found", warning: warnings.join("; ") };
  }
  return { available: true, blocked: false, summary: "no secrets found" };
}

export const GUARDRAILS = [
  { name: "Protected files", description: "Reverts changes to .env, secrets, and git metadata before commit, failing if nothing else was changed." },
  { name: "Diff size cap", description: "Rejects changes larger than MAX_DIFF_LINES (off unless MAX_DIFF_LINES is set)." },
  { name: "Secrets scan", description: "Blocks PR creation if 'tirion secrets scan' finds a secret on a line the task added; other scan problems only warn." },
  { name: "Circuit breaker", description: "Pauses accepting new tasks (default 30 min) after a streak of consecutive failures (default 3)." },
  { name: "Repo allow-list", description: "Refuses tasks for repos not listed in repos.yaml or forks.yaml." },
  { name: "Nightly usage cap", description: "Falls back or refuses tasks after a set number of Tirion process launches per night (default 40)." }
];
