import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { createHandler } from "../../orchestrator/telegram.ts";
import type { NightControl } from "../../orchestrator/telegram.ts";
import { newNightState } from "../../orchestrator/night.ts";
import {
  buildNightRecord,
  formatMorningReport,
  handleApprove,
  handleAsk,
  handleReview,
  isGroundedInRecord,
  lastNightStart,
  morningReport,
} from "../../orchestrator/report.ts";
import type { LogEvent, NightRecord } from "../../orchestrator/report.ts";
import { makeCrew, task } from "./helpers.ts";

class ScriptedFakeProvider implements ModelProvider {
  readonly id: string;
  readonly supports = ["text"] as const;
  private readonly handler: (request: ModelRequest) => ModelResponse;
  constructor(handler: (request: ModelRequest) => ModelResponse, id = "google:gemini-3.5-flash") {
    this.id = id;
    this.handler = handler;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.handler(request);
  }
}

const EVENTS: LogEvent[] = [
  { ts: "2026-12-21T22:00:03Z", agent: "supervisor", task: null, message: "night run starting" },
  { ts: "2026-12-21T22:05:00Z", agent: "builder", task: "t1", message: "running tirion (session nl-t1)" },
  { ts: "2026-12-21T22:40:00Z", agent: "builder", task: "t1", message: "tirion ok via gemini fallback after 1 resume (exit 0, session s1); saved x" },
  { ts: "2026-12-21T23:10:00Z", agent: "supervisor", task: "t2", message: "picked up again at task 2 of 3, step tirion" },
  { ts: "2026-12-22T01:00:00Z", agent: "supervisor", task: null, message: "resuming from checkpoints" },
  { ts: "2026-12-22T02:00:00Z", agent: "intake", task: null, message: "llm: unavailable, using the rule-based intake" },
  { ts: "2026-12-22T03:00:00Z", agent: "gatekeeper", task: "t3", message: "guardrail: secrets scan found 1 secret" },
  { ts: "2026-12-22T06:10:00Z", agent: "supervisor", task: null, message: "night finished" },
];

function fixtureRecord(): NightRecord {
  const tasks = [
    { ...task("t1", "app"), status: "done" as const, gate: "passed", pr_url: "https://github.com/me/app/pull/1", pr_number: 1, attempts: 1 },
    { ...task("t2", "sec-repo"), lane: "security" as const, status: "pr_opened" as const, pr_url: "https://github.com/me/sec-repo/pull/2", pr_number: 2, attempts: 2 },
    { ...task("t3", "app"), status: "failed" as const, reason: "quality gate failed after 2 fix rounds: S1234", attempts: 1 },
  ];
  return buildNightRecord(tasks, EVENTS, { nightKey: "2026-12-21", securityRepos: new Set(["sec-repo"]) });
}

describe("Section C: NightRecord and the morning report", () => {
  it("builds counts and a run window from the task store and the run log", () => {
    const record = fixtureRecord();
    expect(record.windowStart?.toISOString()).toBe("2026-12-21T22:00:03.000Z");
    expect(record.windowEnd?.toISOString()).toBe("2026-12-22T06:10:00.000Z");
    expect(record.counts).toEqual({ tasks: 3, tirionRuns: 1, resumes: 1, fallbacks: 1, crashes: 1, prsWaitingReview: 2 });
    expect(record.tasks.find((t) => t.repo === "sec-repo")?.lane).toBe("security");
    expect(record.tasks.find((t) => t.repo === "app" && t.id === "t1")?.lane).toBe("normal");
  });

  it("covers only the night: older tasks and events are left out", () => {
    const old = { ...task("old", "app"), status: "done" as const, pr_url: "https://github.com/me/app/pull/0", updated_at: "2026-12-20T23:00:00Z" };
    const fresh = { ...task("new", "app"), status: "done" as const, pr_url: "https://github.com/me/app/pull/5", updated_at: "2026-12-22T01:00:00Z" };
    const record = buildNightRecord([old, fresh], EVENTS, { since: new Date("2026-12-22T00:00:00Z") });
    expect(record.tasks.map((t) => t.id)).toEqual(["new"]);
    expect(record.windowStart?.toISOString()).toBe("2026-12-22T01:00:00.000Z");
    expect(record.counts.tirionRuns).toBe(0);
  });

  it("lastNightStart is today's start time once it has passed, else yesterday's", () => {
    const start = { hours: 22, minutes: 0 };
    expect(lastNightStart(new Date(2026, 11, 22, 9, 0), start).getDate()).toBe(21);
    expect(lastNightStart(new Date(2026, 11, 22, 23, 0), start).getDate()).toBe(22);
  });

  it("formats report sections from the fixture NightRecord", () => {
    const text = formatMorningReport(fixtureRecord(), "Closing line.");
    expect(text).toContain("Shipped:");
    expect(text).toContain("app: do t1 https://github.com/me/app/pull/1 (passed)");
    expect(text).toContain("Security lane:");
    expect(text).toContain("sec-repo: do t2 https://github.com/me/sec-repo/pull/2 (pending)");
    expect(text).toContain("Didn't make it:");
    expect(text).toContain("/retry t3");
    expect(text).toContain("What went wrong:");
    expect(text).toContain("Numbers: 3 task(s), 1 Tirion run(s), 1 resume(s), 1 fallback(s), 1 crash(es), 2 PR(s) waiting for review.");
    expect(text.trim().endsWith("Closing line.")).toBe(true);
  });

  it("reporter number lock: a model that invents a number falls back to the deterministic text", async () => {
    const record = fixtureRecord();
    const honestProvider = new ScriptedFakeProvider(() => ({
      text: "Quiet one tonight.",
      content: "Quiet one tonight.",
      toolCalls: [],
      finishReason: "stop",
    }));
    const honest = await morningReport(record, { llmProvider: honestProvider });
    expect(honest.trim().endsWith("Quiet one tonight.")).toBe(true);

    const lyingProvider = new ScriptedFakeProvider(() => ({
      text: "Shipped 47 PRs tonight!",
      content: "Shipped 47 PRs tonight!",
      toolCalls: [],
      finishReason: "stop",
    }));
    const lied = await morningReport(record, { llmProvider: lyingProvider });
    expect(lied.trim().endsWith("Another night's work is in; sleep well.")).toBe(true);
    expect(isGroundedInRecord("Shipped 47 PRs tonight!", record)).toBe(false);
    expect(isGroundedInRecord("Shipped 1 PR tonight!", record)).toBe(true);
  });

  it("falls back to the deterministic closing line with no provider and no GEMINI_API_KEY", async () => {
    const record = fixtureRecord();
    const text = await morningReport(record, {});
    expect(text.trim().endsWith("Another night's work is in; sleep well.")).toBe(true);
  });

  it("Approve marks tonight's gate-passed draft PRs ready and leaves the rest alone", async () => {
    const crew = makeCrew();
    const record = fixtureRecord();
    const result = await handleApprove({ git: crew.deps.git, log: crew.deps.log, record });
    expect(crew.git.readyCalls).toEqual([{ repo: "app", prNumber: 1 }]);
    expect(result).toContain("app: do t1");
  });

  it("Review lists every PR link tonight", () => {
    const text = handleReview(fixtureRecord());
    expect(text).toContain("https://github.com/me/app/pull/1");
    expect(text).toContain("https://github.com/me/sec-repo/pull/2");
  });

  it("Ask answers from the NightRecord only (no provider: the full report)", async () => {
    const text = await handleAsk("what failed?", fixtureRecord(), {});
    expect(text).toContain("Didn't make it:");
  });

  it("/approve, /review, /ask, /report are wired in through the handler (fake Telegram callback commands)", async () => {
    const crew = makeCrew();
    await crew.deps.store.add([task("t1", "app")]);
    await crew.deps.store.mark("t1", { status: "done", gate: "passed", prUrl: "https://github.com/me/app/pull/9", prNumber: 9 });
    const night: NightControl = { state: newNightState(), start: () => true, startsAt: "22:00" };
    const handler = createHandler({ crew: crew.deps, night, readEvents: async () => [] });

    const approved = await handler("/approve");
    expect(approved).toContain("app");
    expect(crew.git.readyCalls).toEqual([{ repo: "app", prNumber: 9 }]);

    const reviewed = await handler("/review");
    expect(reviewed).toContain("https://github.com/me/app/pull/9");

    const asked = await handler("/ask anything?");
    expect(asked).toContain("Numbers:");

    const reported = await handler("/report");
    expect(reported).toContain("Numbers:");
  });
});
