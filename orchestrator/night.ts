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
import { Crash, builderStep, forkSetupStep, gatekeeperStep, oneLine, planner, reporter } from "./agents.ts";
import type { CrewDeps } from "./agents.ts";
import { FORK_SONAR_SETUP_SOURCE } from "./guardrails.ts";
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
    const publish = task.source === FORK_SONAR_SETUP_SOURCE ? forkSetupStep : gatekeeperStep;
    let outcome = task.step === "pr_opened" ? { ok: true, task } : await builderStep(deps, task);
    if (outcome.ok) outcome = await publish(deps, outcome.task);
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
        const cbFailures = parseInt(process.env.CIRCUIT_BREAKER_FAILURES ?? "3", 10);
        let consecutiveFailures = 0;
        let circuitBroken = false;
        let stoppedForNight = false;

        const runOrder = async (order: Task[]): Promise<void> => {
          const total = order.length;
          for (const [index, planned] of order.entries()) {
            const fresh = (await deps.store.get(planned.id)) ?? planned;
            if (fresh.status === "done" || fresh.status === "failed") continue;
            const resuming = IN_FLIGHT.includes(fresh.status);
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
            if (!resuming && circuitBroken) {
                if (!options.only) {
                    await deps.store.carry(`circuit breaker: ${cbFailures} failures in a row`);
                }
                stoppedForNight = true;
                return;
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
            results.push({ id: finished.id, status: finished.status });
            consecutiveFailures = finished.status === "failed" ? consecutiveFailures + 1 : 0;
            if (!circuitBroken && consecutiveFailures >= cbFailures) {
              circuitBroken = true;
              await deps.log.log("supervisor", `guardrail: circuit breaker after ${consecutiveFailures} failures in a row`);
              await deps.notify(`\u26a0\ufe0f Circuit breaker: ${consecutiveFailures} failures in a row. No new tasks will start tonight.`).catch(() => undefined);
            }
          }
        };

        try {
          await runOrder(ctx.order);
          // The queue ran dry before MIN_NIGHT_HOURS: the security lane gives the night more to do.
          const minMs = (options.minNightHours ?? 0) * 3_600_000;
          const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
          const startedAt = state.startedAt ?? now();
          let lastIdleHour = -1;
          while (!options.only && !stoppedForNight && !options.shouldStop?.() && now().getTime() - startedAt.getTime() < minMs) {
            const queued = (await deps.store.list()).filter((task) => task.status === "queued");
            if (queued.length) {
              const more = (await planner(deps)).filter((task) => task.status === "queued");
              if (!more.length) break;
              await runOrder(more);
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
            const elapsedHours = Math.floor((now().getTime() - startedAt.getTime()) / 3_600_000);
            if (elapsedHours !== lastIdleHour) {
              lastIdleHour = elapsedHours;
              await deps.log.log("supervisor", "idle, nothing left to do");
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
    return { status: run.status, order: ctx.order.map((task) => task.id), report };
  } finally {
    state.running = false;
    state.current = null;
  }
}
