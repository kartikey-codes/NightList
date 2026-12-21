// The crew: Intake, Planner, Builder, Gatekeeper, Reporter. Each is a plain async function over
// injected dependencies (queue, log, git, tirion), so tests swap in fakes. night.ts wires them
// into an Omega workflow; telegram.ts calls Intake and Reporter directly.
import { commitBuild, runTirion } from "./builder.ts";
import type { BuilderDeps } from "./builder.ts";
import { IN_FLIGHT, stepReached } from "./types.ts";
import type { GitOps, NewTask, ParsedList, RunLog, Task, TaskStep, TaskStore, Unclear } from "./types.ts";

/** Thrown by tests to simulate the process dying; no agent ever catches it. */
export class Crash extends Error {}

export interface CrewDeps {
  store: TaskStore;
  log: RunLog;
  git: GitOps;
  builder: BuilderDeps;
  parse: (text: string) => Promise<ParsedList>;
  /** Send a Telegram message to the operator. Failures are logged, never fatal. */
  notify: (text: string) => Promise<void>;
  /** Called after every checkpoint is saved (tests use it to simulate a crash). */
  afterStep?: (taskId: string, step: TaskStep) => void | Promise<void>;
}

export interface IntakeResult {
  tasks: NewTask[];
  added: string[];
  duplicates: string[];
  unclear: Unclear[];
}

/** Intake: a Telegram list becomes queued tasks. Repeats are ignored by task id. */
export async function intake(deps: CrewDeps, text: string): Promise<IntakeResult> {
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
export async function builderStep(deps: CrewDeps, start: Task): Promise<StepOutcome> {
  let task = start;
  const say = (message: string) => deps.log.log("builder", message, task.id);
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
    await say(`tirion ${result.kind} (exit ${result.exitCode}, session ${result.sessionId || "?"}); saved ${result.resultPath}${result.error ? `; error: ${result.error}` : ""}`);
    if (!result.ok) {
      const retry = result.kind === "retryable" || result.kind === "timeout";
      const reason = `tirion ${result.kind}: ${excerpt(result.error ?? "no details")}`;
      task = await deps.store.mark(task.id, { status: retry ? "carried" : "failed", reason });
      return { ok: false, task };
    }
    task = await checkpoint(deps, task, "tirion", { status: "running", summary: excerpt(result.finalText, 500) });
  }

  if (!stepReached(task.step, "built")) {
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

/** Gatekeeper (for now): push the branch and open a DRAFT PR, once. The PR step is a checkpoint. */
export async function gatekeeperStep(deps: CrewDeps, start: Task): Promise<StepOutcome> {
  let task = start;
  if (stepReached(task.step, "pr_opened")) {
    await deps.log.log("gatekeeper", `PR already opened: ${task.pr_url ?? "?"}`, task.id);
    return { ok: true, task };
  }
  const pr = await deps.git.publish(task.repo, task.id, `nightlist: ${task.title}`, prBody(task));
  await deps.log.log("gatekeeper", `${pr.created ? "opened" : "reused"} draft PR ${pr.url}`, task.id);
  task = await checkpoint(deps, task, "pr_opened", {
    status: "pr_opened",
    prUrl: pr.url,
    prNumber: pr.number,
    branch: pr.branch,
  });
  return { ok: true, task };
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
