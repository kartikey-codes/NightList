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

/** `task.source` for the fork lane's one-off sonar-setup task (section B.5 of the fork-lane brief). */
export const FORK_SONAR_SETUP_SOURCE = "fork-sonar-setup";

const WORKFLOW_PATH = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;

export function isWorkflowPath(path: string): boolean {
  return WORKFLOW_PATH.test(path);
}

/**
 * A workflow file may only be added or changed by the fork lane's one-off sonar-setup task
 * (`FORK_SONAR_SETUP_SOURCE`), and only on a fork: that is the one place a workflow referencing
 * `secrets.SONAR_TOKEN` may be committed. Every other task's workflow changes are reverted, like a
 * protected path, so a Tirion-written workflow can never leak a secret to an untrusted PR context.
 */
export function isWorkflowChangeAllowed(source: string | undefined, isFork: boolean): boolean {
  return isFork && source === FORK_SONAR_SETUP_SOURCE;
}

export interface SecretsScanResult {
  /** False when `tirion secrets scan` could not be run at all. */
  available: boolean;
  /** True when the scan ran and found something. */
  blocked: boolean;
  summary: string;
}

export interface SecretsScanOptions {
  exec?: ExecFn;
  tirionBin?: string;
  env?: Record<string, string>;
  helpTimeoutMs?: number;
  timeoutMs?: number;
}

/** Runs `tirion secrets scan` over a worktree. Checks --help first to learn its flags. */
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
  const args = ["secrets", "scan", ...(supportsJson ? ["--json"] : []), worktree];
  const run = await exec(command, args, { env, cwd: worktree, timeoutMs: options.timeoutMs ?? 120_000 });
  if (run.spawnError || run.exitCode === null) {
    return { available: false, blocked: false, summary: "secrets scan unavailable" };
  }
  if (run.exitCode === 0) {
    return { available: true, blocked: false, summary: "no secrets found" };
  }
  const detail = run.stdout.trim() || run.stderr.trim() || `exit ${run.exitCode}`;
  return { available: true, blocked: true, summary: detail.split("\n")[0] };
}

export const GUARDRAILS = [
  { name: "Protected files", description: "Reverts changes to .env, secrets, and git metadata before commit, failing if nothing else was changed." },
  { name: "Diff size cap", description: "Rejects changes larger than MAX_DIFF_LINES (off unless MAX_DIFF_LINES is set)." },
  { name: "Secrets scan", description: "Blocks PR creation if 'tirion secrets scan' finds secrets in the worktree." },
  { name: "Circuit breaker", description: "Stops accepting new tasks after a streak of consecutive failures (default 3)." },
  { name: "Repo allow-list", description: "Refuses tasks for repos not listed in repos.yaml or forks.yaml." },
  { name: "Nightly usage cap", description: "Falls back or refuses tasks after a set number of Tirion process launches per night (default 40)." },
  { name: "Workflow files", description: "Reverts any .github/workflows/*.yml change except the fork lane's one-off sonar-setup task, and only on a fork." },
];
