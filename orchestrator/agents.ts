// The crew: Intake, Planner, Builder, Gatekeeper, Reporter. Each is a plain async function over
// injected dependencies (queue, log, git, tirion), so tests swap in fakes. night.ts wires them
// into an Omega workflow; telegram.ts calls Intake and Reporter directly.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { agent, tool } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import { commitBuild, defaultExec, minimalEnv, runSonarFix, runTirion } from "./builder.ts";
import type { BuilderDeps } from "./builder.ts";
import { FORK_SONAR_SETUP_SOURCE, isProtectedPath, isWorkflowChangeAllowed, isWorkflowPath, runSecretsScan } from "./guardrails.ts";
import { getOmegaModel, isLlmAvailable, runLlmAgent } from "./llm.ts";
import { runPy } from "./py.ts";
import type { PyOptions } from "./py.ts";
import { IN_FLIGHT, stepReached } from "./types.ts";
import type { GitOps, NewTask, ParsedList, RunLog, SonarIssue, SonarOps, Task, TaskStep, TaskStore, Unclear } from "./types.ts";

export function levenshteinDistance(a: string, b: string): number {
  const matrix: number[][] = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1,
        );
      }
    }
  }
  return matrix[b.length][a.length];
}

export function matchRepoName(name: string, allowedRepos: readonly string[]): string | null {
  const target = name.trim();
  if (!target) return null;

  const exact = allowedRepos.find((r) => r.toLowerCase() === target.toLowerCase());
  if (exact) return exact;

  const norm = (s: string) => s.toLowerCase().replace(/[-_\s]/g, "");
  const targetNorm = norm(target);
  const squashedMatches = allowedRepos.filter((r) => norm(r) === targetNorm);
  if (squashedMatches.length === 1) return squashedMatches[0];

  const candidates = allowedRepos.filter((r) => levenshteinDistance(targetNorm, norm(r)) <= 2);
  if (candidates.length === 1) return candidates[0];

  return null;
}

export function computeTaskId(repo: string, text: string, dateStr?: string): string {
  const day = dateStr ?? new Date().toISOString().slice(0, 10);
  const normal = text.trim().toLowerCase().replace(/\s+/g, " ");
  const digest = createHash("sha256").update(`${day}|${repo.toLowerCase()}|${normal}`).digest("hex");
  return digest.slice(0, 8);
}

/** A security-lane task is never queued twice for the same finding, across any night. */
export function securityTaskId(repo: string, finding: Pick<SonarIssue, "rule" | "file" | "line">): string {
  const digest = createHash("sha256")
    .update(`${repo.toLowerCase()}|${finding.rule}|${finding.file}|${finding.line ?? ""}`)
    .digest("hex");
  return digest.slice(0, 8);
}

/** Turn one SonarQube backlog finding into a security-lane task for the given repo. */
export function makeSecurityTask(repo: string, finding: SonarIssue): NewTask {
  const location = `${finding.file}:${finding.line ?? "?"}`;
  return {
    id: securityTaskId(repo, finding),
    repo,
    title: `Fix ${finding.rule} in ${location}`,
    details: `${finding.message}\n\nRule: ${finding.rule}\nLocation: ${location}`,
    lane: "security",
    source: "sonar",
    rule: finding.rule,
    file: finding.file,
    line: finding.line,
  };
}

/** Turn one SonarQube backlog finding on a fork into a fork-lane task (section B.6 of the fork-lane
 * brief); otherwise identical to `makeSecurityTask`, so dedup, PR, and gate flow work the same way. */
export function makeForkTask(repo: string, finding: SonarIssue): NewTask {
  return { ...makeSecurityTask(repo, finding), lane: "fork" };
}

export interface PendingClarification {
  rawText: string;
  question: string;
  created_at?: string;
}

export class PyPendingClarificationStore {
  private readonly file: string;
  private readonly pyOptions: PyOptions;

  constructor(file: string, options: PyOptions = {}) {
    this.file = file;
    this.pyOptions = options;
  }

  async get(): Promise<PendingClarification | null> {
    try {
      const out = await runPy<{ value: PendingClarification | null }>(
        "state",
        ["get", this.file, "--key", "pending"],
        this.pyOptions,
      );
      return out.value ?? null;
    } catch {
      return null;
    }
  }

  async set(pending: PendingClarification): Promise<void> {
    await runPy("state", ["set", this.file, "pending", JSON.stringify(pending)], this.pyOptions);
  }

  async clear(): Promise<void> {
    await runPy("state", ["set", this.file, "pending", "null"], this.pyOptions);
  }
}

/** Polling defaults for the Gatekeeper's quality gate wait (overridden by env vars). */
const DEFAULT_GATE_POLL_SECONDS = 60;
const DEFAULT_GATE_WAIT_SECONDS = 15 * 60;
const DEFAULT_FIX_ROUNDS = 2;
const DEFAULT_REANALYSIS_WAIT_SECONDS = 180;

/** Thrown by tests to simulate the process dying; no agent ever catches it. */
export class Crash extends Error {}

export interface CrewDeps {
  store: TaskStore;
  log: RunLog;
  git: GitOps;
  builder: BuilderDeps;
  /** Repo names the night crew is allowed to touch (repos.yaml plus forks.yaml). */
  allowedRepos: string[] | (() => string[]);
  /** Repo names forks.yaml lists: a fork, never an upstream repo. Used by the workflow-file guardrail. */
  forkRepos?: string[] | (() => string[]);
  /** SonarQube Cloud queries (nightlist/sonar.py), used by the Gatekeeper. */
  sonar: SonarOps;
  /** `{repo name: sonar_project_key}` from repos.yaml; a repo missing here has no SonarQube project. */
  sonarProjectKeys: Record<string, string>;
  parse: (text: string) => Promise<ParsedList>;
  /** Send a Telegram message to the operator. Failures are logged, never fatal. */
  notify: (text: string) => Promise<void>;
  /** Called after every checkpoint is saved (tests use it to simulate a crash). */
  afterStep?: (taskId: string, step: TaskStep) => void | Promise<void>;
  llmProvider?: ModelProvider;
  dataDir?: string;
}

export interface IntakeResult {
  tasks: NewTask[];
  added: string[];
  duplicates: string[];
  unclear: Unclear[];
  questions?: string[];
}

/** Intake: a Telegram list becomes queued tasks. Repeats are ignored by task id. */
export async function intake(deps: CrewDeps, text: string): Promise<IntakeResult> {
  const allowed = typeof deps.allowedRepos === "function" ? deps.allowedRepos() : (deps.allowedRepos ?? []);

  if (isLlmAvailable(deps.llmProvider)) {
    const listReposTool = tool({
      name: "list_repos",
      description: "List allowed repository names and descriptions from repos.yaml or forks.yaml",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ repos: allowed }),
    });

    const matchRepoTool = tool({
      name: "match_repo",
      description: "Fuzzy match a repository name against allowed repos in repos.yaml or forks.yaml",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      execute: async ({ name }: { name: string }) => ({ matched: matchRepoName(name, allowed) }),
    });

    const intakeAgent = agent({
      name: "Intake",
      instructions: `You turn user messages into to-do list tasks for NightList.
Use match_repo to match candidate repo names to allowed repository names in repos.yaml or forks.yaml.
You MUST ONLY use repo names that exist in repos.yaml or forks.yaml.
Return structured output with:
- "tasks": array of { "repo": string, "title": string, "details": string }
- "questions": array of strings (if any task or repository is unclear, vague, or ambiguous, include ONE short clarifying question)`,
      model: getOmegaModel(),
      tools: [listReposTool, matchRepoTool],
    });

    const runOutput = await runLlmAgent({
      agent: intakeAgent,
      input: text,
      provider: deps.llmProvider,
      logName: "intake",
      log: deps.log?.log ? deps.log.log.bind(deps.log) : undefined,
    });

    if (runOutput) {
      const rawText = typeof runOutput.content === "string" ? runOutput.content : JSON.stringify(runOutput.content ?? {});
      let parsedJson: { tasks?: Array<{ repo: string; title: string; details: string }>; questions?: string[] } | null = null;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        const match = /\{[\s\S]*\}/.exec(rawText);
        if (match) {
          try { parsedJson = JSON.parse(match[0]); } catch { /* ignore */ }
        }
      }

      if (parsedJson) {
        const tasksToQueue: NewTask[] = [];
        const questions: string[] = parsedJson.questions ?? [];
        if (Array.isArray(parsedJson.tasks)) {
          for (const item of parsedJson.tasks) {
            const matchedRepo = matchRepoName(item.repo, allowed);
            if (matchedRepo) {
              const details = item.details || item.title;
              const title = item.title || details;
              const id = computeTaskId(matchedRepo, details);
              tasksToQueue.push({ id, repo: matchedRepo, title, details });
            } else {
              questions.push(`by '${item.repo || item.title}' do you mean ${allowed.join(" or ")}?`);
            }
          }
        }

        const { added, duplicates } = tasksToQueue.length ? await deps.store.add(tasksToQueue) : { added: [], duplicates: [] };
        await deps.log.log(
          "intake",
          `parsed ${tasksToQueue.length} task(s): ${added.length} new, ${duplicates.length} already known, ${questions.length} unclear`,
        );
        return { tasks: tasksToQueue, added, duplicates, unclear: [], questions };
      }
    }
  }

  const parsed = await deps.parse(text);
  const { added, duplicates } = parsed.tasks.length ? await deps.store.add(parsed.tasks) : { added: [], duplicates: [] };
  await deps.log.log(
    "intake",
    `parsed ${parsed.tasks.length} task(s): ${added.length} new, ${duplicates.length} already known, ${parsed.unclear.length} unclear`,
  );
  for (const item of parsed.unclear) await deps.log.log("intake", `unclear: ${item.text} (${item.reason})`);

  return { tasks: parsed.tasks, added, duplicates, unclear: parsed.unclear };
}

/** Planner (FIFO for now): tasks a dead process left in flight first, then queued, then carried. */
export async function planner(deps: CrewDeps, only?: string): Promise<Task[]> {
  const all = await deps.store.list();
  const rank = (task: Task) => (IN_FLIGHT.includes(task.status) ? 0 : task.status === "queued" ? 1 : task.status === "carried" ? 2 : 3);
  const pending = all.filter((task) => rank(task) < 3).sort((a, b) => rank(a) - rank(b));
  const ordered = only ? pending.filter((task) => task.id === only) : pending;
  await deps.log.log("planner", `planned ${ordered.length} task(s): ${ordered.map((task) => task.id).join(" ") || "none"}`);
  return ordered;
}

export interface StepOutcome {
  ok: boolean;
  task: Task;
}

async function checkpoint(deps: CrewDeps, task: Task, step: TaskStep, patch: Parameters<TaskStore["mark"]>[1]): Promise<Task> {
  const saved = await deps.store.mark(task.id, { ...patch, step });
  await deps.afterStep?.(task.id, step);
  return saved;
}

const excerpt = (text: string, max = 300) => (text.length > max ? `${text.slice(0, max - 1)}\u2026` : text);

/** One line, at most `max` characters: for Telegram. The full text stays in the log. */
export function oneLine(text: string, max = 160): string {
  return excerpt(text.split(/\s+/).filter(Boolean).join(" "), max);
}

/** Builder: worktree, then Tirion, then the crew's commit. Each finished step is a checkpoint. */
export function isRepoAllowed(repoName: string, allowedRepos: readonly string[]): boolean {
  const wanted = repoName.trim().toLowerCase();
  return allowedRepos.some((name) => name.trim().toLowerCase() === wanted);
}

export async function builderStep(deps: CrewDeps, start: Task): Promise<StepOutcome> {
  let task = start;
  const say = (message: string) => deps.log.log("builder", message, task.id);
  if (!isRepoAllowed(task.repo, deps.allowedRepos())) {
    task = await deps.store.mark(task.id, { status: "failed", reason: "guardrail: repo not in repos.yaml or forks.yaml" });
    return { ok: false, task };
  }
  if (task.status === "queued" || task.status === "carried") {
    task = await deps.store.mark(task.id, { status: "running", addAttempt: true });
  }

  if (!stepReached(task.step, "worktree")) {
    const info = await deps.git.createWorktree(task.repo, task.id);
    await say(`worktree ${info.worktree} on ${info.branch} from ${info.base}`);
    task = await checkpoint(deps, task, "worktree", {
      status: "running",
      worktree: info.worktree,
      branch: info.branch,
      base: info.base,
    });
  }
  const worktree = task.worktree as string;

  if (!stepReached(task.step, "tirion")) {
    await say(`running tirion (session nl-${task.id}) in ${worktree}`);
    const result = await runTirion(task, worktree, deps.builder);
    const providerNote = result.fellBack ? ` via ${result.provider} fallback` : "";
    const resumeNote = result.retries ? ` after ${result.retries} resume${result.retries === 1 ? "" : "s"}` : "";
    await say(`tirion ${result.kind}${providerNote}${resumeNote} (exit ${result.exitCode}, session ${result.sessionId || "?"}); saved ${result.resultPath}${result.error ? `; error: ${result.error}` : ""}`);
    if (!result.ok) {
      const retry = result.kind === "retryable" || result.kind === "timeout";
      const reason = `tirion ${result.kind}: ${excerpt(result.error ?? "no details")}`;
      task = await deps.store.mark(task.id, { status: retry ? "carried" : "failed", reason });
      return { ok: false, task };
    }
    task = await checkpoint(deps, task, "tirion", {
      status: "running",
      summary: excerpt(result.finalText, 500),
      provider: result.fellBack ? result.provider : "claude-plan",
    });
  }

  if (!stepReached(task.step, "built")) {
    const changed = await deps.git.changedFiles(worktree);
    const forkRepos = typeof deps.forkRepos === "function" ? deps.forkRepos() : (deps.forkRepos ?? []);
    const workflowAllowed = isWorkflowChangeAllowed(task.source, isRepoAllowed(task.repo, forkRepos));
    const blocked = changed.filter((path) => isProtectedPath(path) || (isWorkflowPath(path) && !workflowAllowed));
    for (const path of blocked) {
      await deps.git.revertFile(worktree, path);
      await say(`guardrail: reverted protected file ${path}`);
    }
    const remaining = changed.filter((path) => !blocked.includes(path));
    if (blocked.length > 0 && remaining.length === 0) {
      task = await deps.store.mark(task.id, { status: "failed", reason: "guardrail: only protected files were changed; nothing left to commit" });
      return { ok: false, task };
    }
    const maxDiffStr = process.env.MAX_DIFF_LINES;
    const maxDiffLines = maxDiffStr ? parseInt(maxDiffStr, 10) : 0;
    const diffStat = await deps.git.diffStat(worktree, task.base ?? "main");
    if (maxDiffLines > 0 && diffStat.total > maxDiffLines) {
      task = await deps.store.mark(task.id, {
        status: "failed",
        reason: `guardrail: diff too large (${diffStat.total} lines changed, over the ${maxDiffLines} line cap)`,
      });
      return { ok: false, task };
    }
    const commit = await commitBuild(task, worktree, deps.git.commit.bind(deps.git));
    await say(`commit ${commit.sha.slice(0, 8)} (${commit.ahead} commit(s) ahead of ${task.base ?? "base"})`);
    if (commit.ahead === 0) {
      const reason = `tirion made no changes${task.summary ? `: ${excerpt(task.summary, 200)}` : ""}`;
      task = await deps.store.mark(task.id, { status: "failed", reason });
      return { ok: false, task };
    }
    task = await checkpoint(deps, task, "built", { status: "built" });
  }
  return { ok: true, task };
}

export function prBody(task: Task): string {
  return [
    `Opened by NightList as a draft. Task \`${task.id}\`.`,
    "",
    `**Task:** ${task.details || task.title}`,
    "",
    task.summary ? `**Tirion's summary:** ${task.summary}` : "",
    "",
    "Not ready to merge until the repo's tests and the SonarQube quality gate pass.",
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
}

/** Open a draft PR once (a checkpoint), then poll the SonarQube quality gate: pass, fail with
 * findings sent back to Tirion for up to SONAR_FIX_ROUNDS, or time out. */
export async function gatekeeperStep(deps: CrewDeps, start: Task): Promise<StepOutcome> {
  let task = start;
  if (!stepReached(task.step, "pr_opened")) {
    if (!task.worktree) {
      task = await deps.store.mark(task.id, { status: "failed", reason: "nothing to publish: the task has no worktree" });
      return { ok: false, task };
    }
    const scan = await runSecretsScan(task.worktree, {
      exec: deps.builder.exec ?? defaultExec,
      tirionBin: deps.builder.tirionBin,
      env: minimalEnv(deps.builder.sourceEnv),
    });
    if (!scan.available) {
      await deps.log.log("gatekeeper", "guardrail: secrets scan unavailable", task.id);
    } else if (scan.blocked) {
      task = await deps.store.mark(task.id, { status: "failed", reason: `guardrail: secrets scan found ${scan.summary}` });
      return { ok: false, task };
    }
    const pr = await deps.git.publish(task.repo, task.id, `nightlist: ${task.title}`, prBody(task));
    await deps.log.log("gatekeeper", `${pr.created ? "opened" : "reused"} draft PR ${pr.url}`, task.id);
    task = await checkpoint(deps, task, "pr_opened", {
      status: "pr_opened",
      prUrl: pr.url,
      prNumber: pr.number,
      branch: pr.branch,
    });
  } else {
    await deps.log.log("gatekeeper", `PR already opened: ${task.pr_url ?? "?"}`, task.id);
  }
  return gateWaitStep(deps, task);
}

/**
 * The fork lane's one-off sonar-setup task (section B.5-6 of the fork-lane brief): push+merge the
 * branch straight into the fork's default branch (never a PR, never upstream), then wait up to
 * SONAR_GATE_WAIT_SECONDS (default 15 min) for the first SonarQube analysis and queue its top 3
 * findings as fork-lane tasks, which go through the normal `builderStep`/`gatekeeperStep` flow.
 */
export async function forkSetupStep(deps: CrewDeps, start: Task): Promise<StepOutcome> {
  let task = start;
  if (!stepReached(task.step, "pr_opened")) {
    if (!task.worktree || !task.branch) {
      task = await deps.store.mark(task.id, { status: "failed", reason: "nothing to merge: the task has no worktree" });
      return { ok: false, task };
    }
    const merge = await deps.git.mergeBranch(task.repo, task.branch, `nightlist: ${task.title}`);
    await deps.log.log("gatekeeper", `merged ${task.branch} straight into ${merge.base} (fork lane sonar setup): ${merge.sha || "?"}`, task.id);
    task = await checkpoint(deps, task, "pr_opened", {
      status: "pr_opened",
      prUrl: merge.sha ? `https://github.com/${task.repo}/commit/${merge.sha}` : "",
      prNumber: 0,
      branch: task.branch,
    });
  } else {
    await deps.log.log("gatekeeper", `already merged: ${task.pr_url ?? "?"}`, task.id);
  }

  const projectKey = deps.sonarProjectKeys[task.repo] ?? "";
  if (!projectKey) {
    task = await deps.store.mark(task.id, { status: "done", gate: "no SonarQube project" });
    await deps.log.log("gatekeeper", "no SonarQube project", task.id);
    return { ok: true, task };
  }

  if (!stepReached(task.step, "gate_waiting")) {
    task = await checkpoint(deps, task, "gate_waiting", {});
  }

  const pollSeconds = Number.parseInt(process.env.SONAR_GATE_POLL_SECONDS ?? "", 10) || DEFAULT_GATE_POLL_SECONDS;
  const waitSeconds = Number.parseInt(process.env.SONAR_GATE_WAIT_SECONDS ?? "", 10) || DEFAULT_GATE_WAIT_SECONDS;
  const attemptsPerWait = Math.max(1, Math.floor(waitSeconds / pollSeconds));
  const sleep = deps.builder.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));

  let seen = false;
  for (let attempt = 0; attempt < attemptsPerWait; attempt++) {
    seen = await deps.sonar.hasAnalysis(projectKey);
    if (seen) break;
    await sleep(pollSeconds * 1000);
  }

  if (!seen) {
    task = await deps.store.mark(task.id, { status: "done", gate: "first analysis not seen in time" });
    await deps.log.log("gatekeeper", "fork lane: first analysis not seen in time", task.id);
    return { ok: true, task };
  }

  const findings = await deps.sonar.backlog(projectKey, 3);
  const newTasks = findings.map((finding) => makeForkTask(task.repo, finding));
  const { added } = newTasks.length ? await deps.store.add(newTasks) : { added: [] as string[] };
  task = await checkpoint(deps, task, "gate_passed", { status: "done", gate: `fork lane: queued ${added.length} finding(s)` });
  await deps.log.log("gatekeeper", `fork lane: first analysis seen, queued ${added.length} finding(s)`, task.id);
  return { ok: true, task };
}

async function say(deps: CrewDeps, task: Task, message: string): Promise<void> {
  await deps.log.log("gatekeeper", message, task.id);
  await deps.notify(message).catch(() => undefined);
}

/** Poll `sonar gate` for a PR, sending findings back to Tirion on ERROR, up to SONAR_FIX_ROUNDS. */
async function gateWaitStep(deps: CrewDeps, start: Task): Promise<StepOutcome> {
  let task = start;
  const projectKey = deps.sonarProjectKeys[task.repo] ?? "";
  if (!projectKey) {
    task = await deps.store.mark(task.id, { status: "done", gate: "no SonarQube project" });
    await deps.log.log("gatekeeper", "no SonarQube project", task.id);
    return { ok: true, task };
  }

  if (!stepReached(task.step, "gate_waiting")) {
    task = await checkpoint(deps, task, "gate_waiting", {});
  }

  const pollSeconds = parseInt(process.env.SONAR_GATE_POLL_SECONDS ?? "", 10) || DEFAULT_GATE_POLL_SECONDS;
  const waitSeconds = parseInt(process.env.SONAR_GATE_WAIT_SECONDS ?? "", 10) || DEFAULT_GATE_WAIT_SECONDS;
  const maxRounds = parseInt(process.env.SONAR_FIX_ROUNDS ?? "", 10) || DEFAULT_FIX_ROUNDS;
  const reanalysisWaitSeconds = parseInt(process.env.SONAR_REANALYSIS_WAIT_SECONDS ?? "", 10) || DEFAULT_REANALYSIS_WAIT_SECONDS;
  const attemptsPerWait = Math.max(1, Math.floor(waitSeconds / pollSeconds));
  const sleep = deps.builder.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const pr = (task.pr_number as string | number) ?? "";
  const worktree = (task.worktree as string) ?? "";

  let round = 0;
  for (;;) {
    let last = { status: "PENDING" as const, conditions: [] as unknown[] };
    for (let attempt = 0; attempt < attemptsPerWait; attempt++) {
      last = await deps.sonar.gate(projectKey, pr);
      if (last.status === "OK" || last.status === "ERROR") break;
      await sleep(pollSeconds * 1000);
    }

    if (last.status === "OK") {
      task = await checkpoint(deps, task, "gate_passed", { status: "done", gate: "passed" });
      await deps.log.log("gatekeeper", "gate passed", task.id);
      return { ok: true, task };
    }

    if (last.status === "ERROR") {
      const issues = await deps.sonar.prIssues(projectKey, pr);
      if (round >= maxRounds) {
        const topRules = issues.slice(0, 3).map((issue) => issue.rule).join(", ") || "no findings reported";
        task = await deps.store.mark(task.id, {
          status: "failed",
          reason: `quality gate failed after ${maxRounds} fix rounds: ${topRules}`,
        });
        return { ok: false, task };
      }
      if (!worktree) {
        // Never run Tirion without a worktree: an empty path would resolve to the NightList repo itself.
        task = await deps.store.mark(task.id, { status: "failed", reason: "quality gate failed and the task has no worktree to fix it in" });
        return { ok: false, task };
      }
      round += 1;
      const msg =`${task.repo}: ${task.title} - gate failed, sent ${issues.length} findings back to Tirion (round ${round}/${maxRounds})`;
      await deps.log.log("gatekeeper", msg, task.id);
      await deps.notify(msg).catch(() => undefined);
      await runSonarFix(task, worktree, deps.builder, issues, round);
      const commit = await deps.git.commit(worktree, `nightlist(${task.id}): sonar fix round ${round}`, task.base);
      if (commit.ahead > 0) {
        const published = await deps.git.publish(task.repo, task.id, `nightlist: ${task.title}`, prBody(task));
        task = await deps.store.mark(task.id, { prUrl: published.url, prNumber: published.number, branch: published.branch });
      }
      await sleep(reanalysisWaitSeconds * 1000);
      continue;
    }

    // NONE or still PENDING after the whole wait: not analysed in time.
    task = await deps.store.mark(task.id, { status: "done", gate: "not analysed in time" });
    await deps.log.log("gatekeeper", "not analysed in time", task.id);
    return { ok: true, task };
  }
}

export function statusIcon(task: Task): string {
  return { done: "\u2705", failed: "\u274c", carried: "\u23ed", queued: "\u23f3" }[task.status as string] ?? "\ud83d\udd27";
}

export function taskLine(task: Task, index?: number): string {
  const head = `${index === undefined ? "" : `${index}. `}${statusIcon(task)} ${task.repo}: ${task.title} [${task.id}]`;
  const tail = task.pr_url ? ` ${task.pr_url}` : task.reason ? ` (${oneLine(task.reason)})` : task.status !== "queued" ? ` (${task.status})` : "";
  return head + tail;
}

export function formatQueue(tasks: Task[]): string {
  return tasks.length ? tasks.map((task, i) => taskLine(task, i + 1)).join("\n") : "The queue is empty.";
}

/** Reporter: a plain text summary of the queue. */
export function reporter(tasks: Task[], now: Date = new Date()): string {
  const count = (status: string) => tasks.filter((task) => task.status === status).length;
  const active = tasks.filter((task) => IN_FLIGHT.includes(task.status)).length;
  const head = `NightList report ${now.toISOString().slice(0, 10)}: ${count("done")} done, ${count("failed")} failed, ${count("carried")} carried, ${count("queued") + active} waiting`;
  return tasks.length ? `${head}\n${tasks.map((task) => taskLine(task)).join("\n")}` : `${head}\nNothing queued.`;
}
