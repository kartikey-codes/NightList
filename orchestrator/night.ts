// The night workflow: an Omega workflow (planner -> executor -> reporter) over the crew.
//
// Crash safety lives in the task queue, not in the workflow graph: every finished step of every task
// is saved by queue.py before the next one starts, and each step first checks that checkpoint. So a
// restart simply runs the workflow again: finished steps are skipped, a Tirion session is resumed and
// a PR is never opened twice.
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import { Crash, builderStep, gatekeeperStep, oneLine, planner, reporter } from "./agents.ts";
import type { CrewDeps } from "./agents.ts";
import { dateKey } from "./scheduler.ts";
import { IN_FLIGHT } from "./types.ts";
import type { NewTask, Task } from "./types.ts";

export interface NightState {
  running: boolean;
  startedAt: Date | null;
  total: number;
  finished: number;
  current: { id: string; repo: string; title: string; startedAt: Date; step: string | null } | null;
}

export function newNightState(): NightState {
  return { running: false, startedAt: null, total: 0, finished: 0, current: null };
}

export interface NightOptions {
  /** Run just this task id. */
  only?: string;
  /** True once the stop time has passed: no new task is started after that. */
  shouldStop?: () => boolean;
  state?: NightState;
  /** Logged as the reason when `resume` found nothing in flight. */
  resume?: boolean;
  now?: () => Date;
  /** The night keeps pulling security-lane work until at least this many hours have passed. Default 6. */
  minNightHours?: number;
  /** The next security-lane task to queue, or null once there is nothing left to pull. */
  pullSecurityWork?: () => Promise<NewTask | null>;
  /** How long to wait between idle checks once there is nothing queued or left to pull. Default 10 minutes. */
  idleWaitMs?: number;
  /** Injectable for tests, so the idle wait does not really sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Sent once per night, formatted like "09:00", for the short end-of-run message. */
  morningReportAt?: string;
}

export interface NightResult {
  status: string;
  order: string[];
  report: string;
}

interface RunContext {
  order: Task[];
  crash?: Crash;
  results?: Array<{ id: string; status: string }>;
  pausedCount?: number;
}

/** Format a duration like "6h09m" (minutes always two digits). */
export function formatNightDuration(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h${String(minutes).padStart(2, "0")}m`;
}

/** Build the last log line of a run: counts cover only the tasks this run worked on. */
export function nightFinishLine(
  results: Array<{ status: string }>,
  durationMs: number,
  status: "completed" | "failed",
  pausedCount = 0,
): string {
  let done = 0;
  let failed = 0;
  let carried = 0;
  for (const result of results) {
    if (result.status === "done") done += 1;
    else if (result.status === "failed") failed += 1;
    else if (result.status === "carried") carried += 1;
  }
  const pauseSuffix = pausedCount > 0 ? ` (circuit breaker paused it ${pausedCount}x)` : "";
  return `Night shift finished, status=${status}, ${formatNightDuration(durationMs)}, ${done} done, ${failed} failed, ${carried} carried${pauseSuffix}`;
}

/** Default/invalid CIRCUIT_BREAKER_PAUSE_MIN falls back to 30; 0 means no wait. */
function circuitBreakerPauseMinutes(): number {
  const raw = parseInt(process.env.CIRCUIT_BREAKER_PAUSE_MIN ?? "30", 10);
  if (!Number.isFinite(raw) || raw < 0) return 30;
  return raw;
}

/** Default/invalid RETRY_LATER_MIN falls back to 30 minutes; 0 turns off same-night retries. */
function retryLaterMinutes(): number {
  const raw = parseInt(process.env.RETRY_LATER_MIN ?? "30", 10);
  if (!Number.isFinite(raw) || raw < 0) return 30;
  return raw;
}

/** True for a task carried over only because the Claude connection to Tirion kept dropping (not a
 * guardrail, a failed gate, no changes, or any other reason). */
function droppedConnection(task: Task): boolean {
  return task.status === "carried" && (task.reason ?? "").startsWith("tirion retryable:");
}

/** The night a run belongs to: the date of its start time minus 12 hours, so a run that starts
 * after midnight still belongs to the night before (and a restart after midnight does not count as
 * a new night for the same-night retry limit). */
function nightKeyFor(startedAt: Date): string {
  return dateKey(new Date(startedAt.getTime() - 12 * 3_600_000));
}

/** One short Telegram line for a task that did not finish; the full reason is in the log. */
export function problemLine(label: string, task: Pick<Task, "repo" | "title">, reason = ""): string {
  const why = oneLine(reason);
  return `${label}: ${task.repo}: ${oneLine(task.title, 60)}${why ? ` \u2014 ${why}` : ""}`;
}

/** Work one task through Builder and Gatekeeper, telling the operator how it went. */
export async function runTask(deps: CrewDeps, task: Task): Promise<Task> {
  const say = (agent: string, message: string) => deps.log.log(agent, message, task.id);
  const tell = async (text: string) => {
    try {
      await deps.notify(text);
    } catch (error) {
      await say("reporter", `could not send Telegram message: ${(error as Error).message}`);
    }
  };
  try {
    if (task.status === "done" && task.step === "pr_opened") return task;
    let outcome = task.step === "pr_opened" ? { ok: true, task } : await builderStep(deps, task);
    if (outcome.ok) outcome = await gatekeeperStep(deps, outcome.task);
    if (!outcome.ok) {
      await say("supervisor", `${outcome.task.status}: ${outcome.task.reason ?? ""}`);
      await tell(problemLine(outcome.task.status === "failed" ? "\u274c Failed" : "\u23ed Carried over", outcome.task, outcome.task.reason));
      return outcome.task;
    }
    const done = await deps.store.mark(task.id, { status: "done" });
    await say("supervisor", `done: ${done.pr_url}`);
    const gateInfo = done.gate ? ` (done, ${done.gate === "passed" ? "gate passed" : done.gate})` : "";
    await tell(`\u2705 ${done.repo}: ${done.title}${gateInfo}\n${done.pr_url ?? ""}`.trim());
    return done;
  } catch (error) {
    if (error instanceof Crash) throw error;
    const reason = `error: ${(error as Error).message}`;
    await say("supervisor", reason);
    const carried = await deps.store.mark(task.id, { status: "carried", reason });
    await tell(problemLine("\u23ed Carried over", carried, reason));
    return carried;
  }
}

function crewTools(deps: CrewDeps, options: NightOptions, ctx: RunContext): ToolRegistry {
  const tools = new ToolRegistry();
  const now = options.now ?? (() => new Date());
  const state = options.state ?? newNightState();

  tools.register(
    tool({
      name: "planner",
      description: "Order tonight's tasks: unfinished work first, then queued, then carried over.",
      inputSchema: { only: "string" },
      execute: async ({ only }: { only?: string }) => {
        ctx.order = await planner(deps, only || undefined);
        state.total = ctx.order.length;
        return { order: ctx.order.map((task) => task.id), count: ctx.order.length };
      },
    }),
  );

  tools.register(
    tool({
      name: "executor",
      description: "Run the Builder and Gatekeeper over the planned tasks, one after another.",
      inputSchema: { count: "string" },
      execute: async () => {
        const results: Array<{ id: string; status: string }> = [];
        ctx.results = results;
        const cbFailures = parseInt(process.env.CIRCUIT_BREAKER_FAILURES ?? "3", 10);
        let consecutiveFailures = 0;
        let pauseUntil: number | null = null;
        let stoppedForNight = false;
        const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
        const retryLaterMin = retryLaterMinutes();
        const nightKey = nightKeyFor(state.startedAt ?? now());
        const notRetriedTonight = (t: Task) => t.retried_night !== nightKey;
        const dueForRetry = (tasks: Task[]): Task | undefined =>
          retryLaterMin > 0
            ? tasks.find(
                (t) =>
                  droppedConnection(t) &&
                  notRetriedTonight(t) &&
                  now().getTime() - new Date(t.updated_at ?? 0).getTime() >= retryLaterMin * 60_000,
              )
            : undefined;
        const anyPendingRetry = (tasks: Task[]): boolean =>
          retryLaterMin > 0 && tasks.some((t) => droppedConnection(t) && notRetriedTonight(t));

        const runOrder = async (order: Task[]): Promise<void> => {
          const total = order.length;
          for (const [index, planned] of order.entries()) {
            const fresh = (await deps.store.get(planned.id)) ?? planned;
            if (fresh.status === "done" || fresh.status === "failed") continue;
            const resuming = IN_FLIGHT.includes(fresh.status);
            if (pauseUntil !== null && !resuming) {
              // Any time already spent idle-waiting or working other tasks since the breaker tripped
              // counts against the pause: wait only what is left of it, not the full length again.
              let remaining = Math.max(0, pauseUntil - now().getTime());
              pauseUntil = null;
              let interrupted = false;
              while (remaining > 0) {
                if (options.shouldStop?.()) {
                  interrupted = true;
                  break;
                }
                const step = Math.min(remaining, options.idleWaitMs ?? 600_000);
                await sleep(step);
                remaining -= step;
              }
              if (!interrupted) {
                await deps.log.log("supervisor", "circuit breaker: resuming after the pause");
              }
            }
            const usageCap = parseInt(process.env.NIGHT_MAX_TIRION_RUNS ?? "40", 10);
            if (!resuming && deps.builder.tirionLaunches !== undefined && deps.builder.tirionLaunches >= usageCap) {
                const fallbackDisabled = process.env.TIRION_FALLBACK_PROFILE === "";
                if (!fallbackDisabled) {
                    deps.builder.forceFallback = true;
                }
                if (!options.only) {
                    if (fallbackDisabled) {
                        const carried = await deps.store.carry("usage cap reached");
                        await deps.log.log("supervisor", `guardrail: usage cap reached: carried ${carried.length} task(s) over`);
                    } else {
                        await deps.log.log("supervisor", "guardrail: usage cap reached, forcing the fallback profile for new tasks");
                    }
                }
                if (fallbackDisabled) {
                    stoppedForNight = true;
                    return;
                }
            }
            if (!resuming && options.shouldStop?.()) {
              if (!options.only) {
                const carried = await deps.store.carry("the night ended (stop time) before this task started");
                await deps.log.log("supervisor", `stop time reached: carried ${carried.length} task(s) over`);
              }
              stoppedForNight = true;
              return;
            }
            if (resuming) {
              await deps.log.log("supervisor", `picked up again at task ${index + 1} of ${total}, step ${fresh.step ?? "start"}`, fresh.id);
            }
            state.current = { id: fresh.id, repo: fresh.repo, title: fresh.title, startedAt: now(), step: fresh.step };
            const finished = await runTask(deps, fresh);
            state.finished += 1;
            state.current = null;
            const existingResult = results.findIndex((r) => r.id === finished.id);
            if (existingResult >= 0) results[existingResult] = { id: finished.id, status: finished.status };
            else results.push({ id: finished.id, status: finished.status });
            consecutiveFailures = finished.status === "failed" ? consecutiveFailures + 1 : 0;
            if (consecutiveFailures >= cbFailures) {
              consecutiveFailures = 0;
              const pauseMin = circuitBreakerPauseMinutes();
              pauseUntil = now().getTime() + pauseMin * 60_000;
              ctx.pausedCount = (ctx.pausedCount ?? 0) + 1;
              await deps.log.log("supervisor", `guardrail: circuit breaker: ${cbFailures} failures in a row, pausing ${pauseMin} min`);
              await deps.notify(`\u26a0\ufe0f Circuit breaker: ${cbFailures} failures in a row. Pausing ${pauseMin} min, then carrying on.`).catch(() => undefined);
            }
          }
        };

        try {
          await runOrder(ctx.order);
          // The queue ran dry before MIN_NIGHT_HOURS: the security lane gives the night more to do.
          // A task carried only because the Claude connection kept dropping gets one more try tonight too.
          const minMs = (options.minNightHours ?? 0) * 3_600_000;
          const startedAt = state.startedAt ?? now();
          let lastIdleQuarterHour = -1;
          while (
            !options.only &&
            !stoppedForNight &&
            !options.shouldStop?.() &&
            (now().getTime() - startedAt.getTime() < minMs || anyPendingRetry(await deps.store.list()))
          ) {
            const queued = (await deps.store.list()).filter((task) => task.status === "queued");
            if (queued.length) {
              const more = (await planner(deps)).filter((task) => task.status === "queued");
              if (!more.length) break;
              await runOrder(more);
              continue;
            }
            const retryCandidate = dueForRetry(await deps.store.list());
            if (retryCandidate) {
              // Requeue it the way /retry does (clears the reason, keeps step/worktree/branch/attempts),
              // then run it through the same path as any other task: worktree and Tirion session resume.
              await deps.store.mark(retryCandidate.id, { status: "failed", retriedNight: nightKey });
              const { requeued } = await deps.store.requeue([retryCandidate.id]);
              if (requeued.length) {
                await deps.log.log("supervisor", `night: trying task ${retryCandidate.id} again (attempt 2 tonight)`, retryCandidate.id);
                await runOrder(requeued);
              }
              continue;
            }
            const pulled = options.pullSecurityWork ? await options.pullSecurityWork() : null;
            if (pulled) {
              const { added } = await deps.store.add([pulled]);
              if (added.length) await deps.log.log("planner", `security lane: queued ${pulled.repo}: ${pulled.title}`);
              continue;
            }
            // Only a night with a stop time waits; a daytime /run or resume ends when the work does.
            if (!options.shouldStop) break;
            // Nothing to do right now: wait and look again (new Telegram tasks, new findings).
            const elapsedMinutes = Math.floor((now().getTime() - startedAt.getTime()) / 60_000);
            const quarterHour = Math.floor(elapsedMinutes / 15);
            if (quarterHour !== lastIdleQuarterHour) {
              lastIdleQuarterHour = quarterHour;
              await deps.log.log("supervisor", `idle, nothing left to do (${elapsedMinutes} min into the night)`);
            }
            await sleep(options.idleWaitMs ?? 600_000);
          }
        } catch (error) {
          if (error instanceof Crash) ctx.crash = error;
          throw error;
        } finally {
          state.current = null;
        }
        return { results };
      },
    }),
  );

  tools.register(
    tool({
      name: "reporter",
      description: "Write the plain text summary of the night.",
      inputSchema: { count: "string" },
      execute: async () => {
        const text = reporter(await deps.store.list(), now());
        await deps.log.log("reporter", `summary: ${text.split("\n")[0]}`);
        return { text };
      },
    }),
  );
  return tools;
}

export function nightWorkflow() {
  return defineWorkflow({
    id: "nightlist-night",
    name: "NightList night run",
    steps: [
      inputStep(),
      toolStep("plan", "planner", { arguments: { only: "{{input.only}}" } }),
      toolStep("execute", "executor", { arguments: { count: "{{nodes.plan.content.count}}" } }),
      toolStep("report", "reporter", { arguments: { count: "{{nodes.execute.content.results.length}}" } }),
      outputStep("final", { inputFrom: "nodes.report.content.text" }),
    ],
  }).workflow;
}

/** Run the night once: plan, work every task, send the report. Safe to call again after a crash. */
export async function runNight(deps: CrewDeps, options: NightOptions = {}): Promise<NightResult> {
  const state = options.state ?? newNightState();
  const now = options.now ?? (() => new Date());
  const ctx: RunContext = { order: [] };
  state.running = true;
  state.startedAt = now();
  state.finished = 0;
  if (deps.builder) {
    deps.builder.tirionLaunches = 0;
    deps.builder.forceFallback = false;
  }
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: crewTools(deps, { ...options, state }, ctx), providers: new ProviderRegistry() }),
    agents: [],
    journal: false, // every tool step is idempotent through the queue checkpoints
    onEvent: (event: { kind: string; nodeId?: string }) => {
      if (event.kind === "workflow.step.started" || event.kind === "workflow.step.finished") {
        void deps.log.log("workflow", `${event.kind.replace("workflow.", "")} ${event.nodeId ?? ""}`.trim());
      }
    },
  });
  try {
    await deps.log.log("supervisor", options.resume ? "resuming from checkpoints" : "night run starting");
    await deps.notify(`\ud83c\udf19 Night run started: ${(await deps.store.list()).filter((t) => t.status !== "done" && t.status !== "failed").length} task(s) waiting.`).catch(() => undefined);
    const run = await runner.run(nightWorkflow(), { input: { only: options.only ?? "" } });
    if (ctx.crash) throw ctx.crash;
    if (run.status !== "succeeded") {
      const failed = run.steps.find((step: { status: string }) => step.status === "failed") as { nodeId?: string; error?: unknown } | undefined;
      throw new Error(`night workflow ${run.status}${failed ? ` at ${failed.nodeId}: ${String(failed.error)}` : ""}`);
    }
    const report = String(run.output ?? "");
    await deps.notify(report).catch(() => undefined);
    if (options.morningReportAt) {
      await deps.notify(`\ud83c\udf19 night finished, report at ${options.morningReportAt}`).catch(() => undefined);
    }
    await deps.log.log("supervisor", nightFinishLine(ctx.results ?? [], now().getTime() - (state.startedAt ?? now()).getTime(), "completed", ctx.pausedCount ?? 0));
    return { status: run.status, order: ctx.order.map((task) => task.id), report };
  } catch (error) {
    if (!(error instanceof Crash)) {
      await deps.log
        .log("supervisor", nightFinishLine(ctx.results ?? [], now().getTime() - (state.startedAt ?? now()).getTime(), "failed", ctx.pausedCount ?? 0))
        .catch(() => undefined);
    }
    throw error;
  } finally {
    state.running = false;
    state.current = null;
  }
}
