import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { createHandler } from "../../orchestrator/telegram.ts";
import type { NightControl } from "../../orchestrator/telegram.ts";
import { newNightState } from "../../orchestrator/night.ts";
import {
  buildNightRecord,
  describeReason,
  formatMorningReport,
  handleApprove,
  handleAsk,
  handleReview,
  isGroundedInRecord,
  lastNightStart,
  morningReport,
  pickDefaultClosingLine,
  CLOSING_LINES,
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

const CLEAN_EVENTS: LogEvent[] = [
  { ts: "2026-12-21T22:00:00Z", agent: "supervisor", task: null, message: "night run starting" },
  { ts: "2026-12-21T22:05:00Z", agent: "builder", task: "t1", message: "running tirion (session nl-t1)" },
  { ts: "2026-12-21T22:40:00Z", agent: "builder", task: "t1", message: "tirion ok (exit 0, session s1); saved x" },
  { ts: "2026-12-22T04:09:00Z", agent: "supervisor", task: null, message: "Night shift finished, status=completed, 6h09m, 1 done, 0 failed, 0 carried" },
];

function cleanRecord(): NightRecord {
  const tasks = [
    { ...task("t1", "app"), status: "done" as const, gate: "passed", pr_url: "https://github.com/me/app/pull/1", pr_number: 1, attempts: 1 },
  ];
  return buildNightRecord(tasks, CLEAN_EVENTS, { nightKey: "2026-12-21" });
}

const MIXED_EVENTS: LogEvent[] = [
  { ts: "2026-12-21T22:00:03Z", agent: "supervisor", task: null, message: "night run starting" },
  { ts: "2026-12-21T22:05:00Z", agent: "builder", task: "t1", message: "running tirion (session nl-t1)" },
  { ts: "2026-12-21T22:40:00Z", agent: "builder", task: "t1", message: "tirion ok via gemini fallback after 1 resume (exit 0, session s1); saved x" },
  { ts: "2026-12-21T23:10:00Z", agent: "supervisor", task: "t2", message: "picked up again at task 2 of 3, step tirion" },
  { ts: "2026-12-22T01:00:00Z", agent: "supervisor", task: null, message: "resuming from checkpoints" },
  { ts: "2026-12-22T02:00:00Z", agent: "intake", task: null, message: "llm: unavailable, using the rule-based intake" },
  { ts: "2026-12-22T03:00:00Z", agent: "gatekeeper", task: "t3", message: "guardrail: secrets scan found 1 secret" },
  { ts: "2026-12-22T06:10:00Z", agent: "supervisor", task: null, message: "night finished" },
];

function mixedRecord(): NightRecord {
  const tasks = [
    { ...task("t1", "app"), status: "done" as const, gate: "passed", pr_url: "https://github.com/me/app/pull/1", pr_number: 1, attempts: 1 },
    { ...task("t2", "sec-repo"), status: "pr_opened" as const, pr_url: "https://github.com/me/sec-repo/pull/2", pr_number: 2, attempts: 2 },
    { ...task("t3", "app"), status: "failed" as const, reason: "guardrail: secrets scan found 1 secret on an added line", attempts: 1 },
  ];
  return buildNightRecord(tasks, MIXED_EVENTS, { nightKey: "2026-12-21" });
}

describe("Section 9j: the morning report", () => {
  it("builds counts and a run window from the task store and the run log", () => {
    const record = mixedRecord();
    expect(record.windowStart?.toISOString()).toBe("2026-12-21T22:00:03.000Z");
    expect(record.windowEnd?.toISOString()).toBe("2026-12-22T06:10:00.000Z");
    expect(record.counts).toEqual({ tasks: 3, tirionRuns: 1, resumes: 1, fallbacks: 1, crashes: 1, prsWaitingReview: 2 });
  });

  it("lastNightStart is today's start time once it has passed, else yesterday's", () => {
    const start = { hours: 22, minutes: 0 };
    expect(lastNightStart(new Date(2026, 11, 22, 9, 0), start).getDate()).toBe(21);
    expect(lastNightStart(new Date(2026, 11, 22, 23, 0), start).getDate()).toBe(22);
  });

  it("headline: a clean night", () => {
    const text = formatMorningReport(cleanRecord(), "Closing line.");
    expect(text).toContain("Good morning! 1 done, 0 failed, 0 carried over, in 6h09m.");
    expect(pickDefaultClosingLine(cleanRecord())).toBe(CLOSING_LINES.clean);
  });

  it("headline: a mixed night, never calling a gate-unchecked task good", () => {
    const text = formatMorningReport(mixedRecord(), "Closing line.");
    expect(text).toContain("Good morning! 1 done, 1 failed, 0 carried over, in 8h10m.");
    expect(text).toContain("Done:");
    expect(text).toContain("app: do t1 https://github.com/me/app/pull/1 \u2014 SonarQube passed");
    expect(text).toContain("What went wrong:");
    expect(text).toContain("a secret");
    expect(text).toContain("The night:");
    expect(text).toContain("Needs you today:");
    expect(text.trim().endsWith("Closing line.")).toBe(true);
  });

  it("a night with everything failed", () => {
    const tasks = [
      { ...task("t1", "app"), status: "failed" as const, reason: "tirion timeout: tirion timed out (exit 143)" },
      { ...task("t2", "app"), status: "failed" as const, reason: "quality gate failed after 2 fix rounds: S1234" },
    ];
    const record = buildNightRecord(tasks, CLEAN_EVENTS);
    const text = formatMorningReport(record, "");
    expect(text).toContain("Good morning! 0 done, 2 failed, 0 carried over");
    expect(text).toContain("- nothing finished tonight");
    expect(pickDefaultClosingLine(record)).toBe(CLOSING_LINES.rough);
  });

  it("nothing queued: a night with no finished task says so plainly", () => {
    const record = buildNightRecord([], []);
    const text = formatMorningReport(record, "");
    expect(text).toContain("Good morning! Nothing finished overnight.");
    expect(text).not.toContain("Needs you today:");
    expect(pickDefaultClosingLine(record)).toBe(CLOSING_LINES.quiet);
  });

  it("a night with a pause and a restart", () => {
    const events: LogEvent[] = [
      { ts: "2026-12-21T22:00:00Z", agent: "supervisor", task: null, message: "night run starting" },
      { ts: "2026-12-21T23:00:00Z", agent: "supervisor", task: null, message: "guardrail: circuit breaker: 3 failures in a row, pausing 30 min" },
      { ts: "2026-12-21T23:30:00Z", agent: "supervisor", task: null, message: "circuit breaker: resuming after the pause" },
      { ts: "2026-12-22T01:00:00Z", agent: "supervisor", task: null, message: "resuming from checkpoints" },
      { ts: "2026-12-22T04:00:00Z", agent: "supervisor", task: null, message: "Night shift finished, status=completed" },
    ];
    const record = buildNightRecord([], events);
    const text = formatMorningReport(record, "");
    expect(text).toContain("The night:");
    expect(text).toContain("started");
    expect(text).toContain("circuit breaker paused the run for 30 min");
    expect(text).toContain("resumed after the pause");
    expect(text).toContain("killed and restarted");
    expect(text).toContain("finished");
    expect(record.counts.crashes).toBe(1);
    expect(pickDefaultClosingLine(record)).toBe(CLOSING_LINES.restart);
  });

  it("real reasons from a real night get plain sentences, not raw text", () => {
    expect(describeReason("circuit breaker: 3 failures in a row")).toBe("not started: the run stopped after 3 failures in a row");
    expect(describeReason("tirion failed: tirion exited with 1: non-interactive prompt requested permission to run `rm -rf`")).toBe(
      "Tirion asked for a permission and nobody was awake to answer",
    );
  });

  it("real guardrail log lines are shown in plain words, never the word guardrail or a brace", () => {
    const events: LogEvent[] = [
      { ts: "2026-12-21T22:00:00Z", agent: "supervisor", task: null, message: "night run starting" },
      { ts: "2026-12-21T23:00:00Z", agent: "gatekeeper", task: "t1", message: 'guardrail: secrets scan found {' },
      { ts: "2026-12-21T23:05:00Z", agent: "gatekeeper", task: "t2", message: 'guardrail: secrets scan found {' },
      { ts: "2026-12-21T23:10:00Z", agent: "gatekeeper", task: "t3", message: 'guardrail: secrets scan found {' },
      { ts: "2026-12-21T23:15:00Z", agent: "gatekeeper", task: "t4", message: 'guardrail: secrets scan found {' },
      { ts: "2026-12-21T23:20:00Z", agent: "gatekeeper", task: "t5", message: "guardrail: reverted protected file Backend/.env.example" },
      { ts: "2026-12-21T23:25:00Z", agent: "supervisor", task: null, message: "guardrail: circuit breaker after 3 failures in a row" },
      {
        ts: "2026-12-22T00:00:00Z",
        agent: "supervisor",
        task: null,
        message: "guardrail: circuit breaker: 3 failures in a row, pausing 30 min",
      },
      { ts: "2026-12-22T04:00:00Z", agent: "supervisor", task: null, message: "night finished" },
    ];
    const record = buildNightRecord([], events);
    expect(record.whatWentWrong).not.toEqual(expect.arrayContaining([expect.stringContaining("guardrail")]));
    expect(record.whatWentWrong).not.toEqual(expect.arrayContaining([expect.stringContaining("{")]));
    expect(record.whatWentWrong).toContain("the secrets check blocked 4 tasks");
    expect(record.whatWentWrong).toContain("changes to a protected file were undone: Backend/.env.example");
    expect(record.whatWentWrong).toContain("the run stopped after 3 failures in a row");
    // Only one line for the pause case, not a duplicate "run stopped" line for the same event.
    expect(record.whatWentWrong.filter((line) => line.includes("3 failures in a row")).length).toBe(1);
    expect(record.whatWentWrong.some((line) => /pausing|paused/.test(line))).toBe(true);
  });

  it("the headline's duration ends at the last finish line, not the time the report was made", () => {
    const events: LogEvent[] = [
      { ts: "2026-12-21T22:00:00Z", agent: "supervisor", task: null, message: "night run starting" },
      { ts: "2026-12-22T04:30:00Z", agent: "supervisor", task: null, message: "Night shift finished, status=completed" },
      { ts: "2026-12-22T09:07:00Z", agent: "reporter", task: null, message: "morning report sent" },
    ];
    const record = buildNightRecord([], events);
    expect(record.windowStart?.toISOString()).toBe("2026-12-21T22:00:00.000Z");
    expect(record.windowEnd?.toISOString()).toBe("2026-12-22T04:30:00.000Z");
    const text = formatMorningReport(record, "");
    expect(text).toContain("6h30m");
    expect(text).not.toContain("6h32m");
  });

  it("the restart closing line never says the work is in when something is carried over or unfinished", () => {
    const events: LogEvent[] = [
      { ts: "2026-12-21T22:00:00Z", agent: "supervisor", task: null, message: "night run starting" },
      { ts: "2026-12-22T01:00:00Z", agent: "supervisor", task: null, message: "resuming from checkpoints" },
      { ts: "2026-12-22T04:00:00Z", agent: "supervisor", task: null, message: "night finished" },
    ];
    const carriedRecord = buildNightRecord(
      [{ ...task("t1", "app"), status: "carried" as const }, { ...task("t2", "app"), status: "done" as const }],
      events,
    );
    expect(pickDefaultClosingLine(carriedRecord)).toBe(CLOSING_LINES.restartFailed);

    const notFinishedRecord = buildNightRecord(
      [{ ...task("t1", "app"), status: "running" as const }, { ...task("t2", "app"), status: "done" as const }],
      events,
    );
    expect(pickDefaultClosingLine(notFinishedRecord)).toBe(CLOSING_LINES.restartFailed);

    const cleanRestart = buildNightRecord([{ ...task("t1", "app"), status: "done" as const }], events);
    expect(pickDefaultClosingLine(cleanRestart)).toBe(CLOSING_LINES.restart);
    expect(CLOSING_LINES.restartFailed).not.toContain("the work is in");
  });

  it("every known reason gets a clear sentence; an unknown one is quoted and shortened", () => {
    expect(describeReason("tirion retryable: provider unreachable (exit 75)")).toContain("Claude connection dropped");
    expect(describeReason("tirion timeout: tirion timed out (exit 143)")).toContain("timed out");
    expect(describeReason("tirion made no changes: nothing needed doing")).toContain("no changes");
    expect(describeReason("guardrail: secrets scan found 1 secret")).toContain("secret");
    expect(describeReason("guardrail: only protected files were changed; nothing left to commit")).toContain("protected file");
    expect(describeReason("quality gate failed after 2 fix rounds: S1234")).toContain("quality gate failed");
    expect(describeReason("guardrail: usage cap reached: carried 1 task(s) over")).toContain("usage limit");
    expect(describeReason(undefined)).toBe("no reason recorded");
    expect(describeReason("some never-seen-before engine hiccup that goes on and on and on and on and on and on")).toMatch(/^".*"$/);
  });

  it("25 tasks stay under the character limit, with every failure shown and the done list shortened", () => {
    const tasks = Array.from({ length: 25 }, (_, i) =>
      i < 5
        ? { ...task(`d${i}`, "app"), status: "done" as const, gate: "passed", pr_url: `https://github.com/me/app/pull/${i}`, attempts: 1 }
        : { ...task(`f${i}`, "app"), status: "failed" as const, reason: `tirion timeout: run ${i} timed out` },
    );
    const record = buildNightRecord(tasks, CLEAN_EVENTS);
    const text = formatMorningReport(record, "Good night.");
    expect(text.length).toBeLessThan(3500);
    for (let i = 5; i < 25; i++) expect(text).toContain(`f${i}`);
  });

  it("a missing PR or gate is left out, not invented", () => {
    const tasks = [{ ...task("t1", "app"), status: "done" as const }];
    const record = buildNightRecord(tasks, CLEAN_EVENTS);
    const text = formatMorningReport(record, "");
    expect(text).toContain("(no PR link)");
    expect(text).toContain("SonarQube not checked");
  });

  it("reporter number lock: a model that invents a number falls back to the deterministic text", async () => {
    const record = mixedRecord();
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
    expect(lied.trim().endsWith(pickDefaultClosingLine(record))).toBe(true);
    expect(isGroundedInRecord("Shipped 47 PRs tonight!", record)).toBe(false);
    expect(isGroundedInRecord("Shipped 1 PR tonight!", record)).toBe(true);
  });

  it("falls back to the deterministic closing line with no provider and no GEMINI_API_KEY", async () => {
    const record = mixedRecord();
    const text = await morningReport(record, {});
    expect(text.trim().endsWith(pickDefaultClosingLine(record))).toBe(true);
  });

  it("Approve marks tonight's gate-passed draft PRs ready and leaves the rest alone", async () => {
    const crew = makeCrew();
    const record = mixedRecord();
    const result = await handleApprove({ git: crew.deps.git, log: crew.deps.log, record });
    expect(crew.git.readyCalls).toEqual([{ repo: "app", prNumber: 1 }]);
    expect(result).toContain("app: do t1");
  });

  it("Review lists every PR link tonight", () => {
    const text = handleReview(mixedRecord());
    expect(text).toContain("https://github.com/me/app/pull/1");
    expect(text).toContain("https://github.com/me/sec-repo/pull/2");
  });

  it("Ask answers from the NightRecord only (no provider: the full report)", async () => {
    const text = await handleAsk("what failed?", mixedRecord(), {});
    expect(text).toContain("What went wrong:");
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
