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
import { IN_FLIGHT } from "./types.ts";
import type { Task } from "./types.ts";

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
    let outcome = task.step === "pr_opened" ? { ok: true, task } : await builderStep(deps, task);
    if (outcome.ok) outcome = await gatekeeperStep(deps, outcome.task);
    if (!outcome.ok) {
      await say("supervisor", `${outcome.task.status}: ${outcome.task.reason ?? ""}`);
      await tell(problemLine(outcome.task.status === "failed" ? "\u274c Failed" : "\u23ed Carried over", outcome.task, outcome.task.reason));
      return outcome.task;
    }
    const done = await deps.store.mark(task.id, { status: "done" });
    await say("supervisor", `done: ${done.pr_url}`);
    await tell(`\u2705 ${done.repo}: ${done.title}\n${done.pr_url ?? ""}`);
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
        const total = ctx.order.length;
        try {
          for (const [index, planned] of ctx.order.entries()) {
            const fresh = (await deps.store.get(planned.id)) ?? planned;
            if (fresh.status === "done" || fresh.status === "failed") continue;
            const resuming = IN_FLIGHT.includes(fresh.status);
            if (!resuming && options.shouldStop?.()) {
              if (!options.only) {
                const carried = await deps.store.carry("the night ended (stop time) before this task started");
                await deps.log.log("supervisor", `stop time reached: carried ${carried.length} task(s) over`);
              }
              break;
            }
            if (resuming) {
              await deps.log.log("supervisor", `picked up again at task ${index + 1} of ${total}, step ${fresh.step ?? "start"}`, fresh.id);
            }
            state.current = { id: fresh.id, repo: fresh.repo, title: fresh.title, startedAt: now(), step: fresh.step };
            const finished = await runTask(deps, fresh);
            state.finished += 1;
            state.current = null;
            results.push({ id: finished.id, status: finished.status });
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
    return { status: run.status, order: ctx.order.map((task) => task.id), report };
  } finally {
    state.running = false;
    state.current = null;
  }
}
