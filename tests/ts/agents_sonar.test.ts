import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builderStep, makeSecurityTask, mentionsSonar } from "../../orchestrator/agents.ts";
import type { SonarIssue } from "../../orchestrator/types.ts";
import { makeCrew, makeFakeSonar, task } from "./helpers.ts";

describe("mentionsSonar", () => {
  it("matches sonar, sonarqube, quality gate, vulnerability, hotspot, code smell and coverage, case-insensitively", () => {
    for (const text of [
      "check why Sonar is unhappy",
      "SonarQube findings for this repo",
      "the quality gate is failing",
      "the quality gates are failing",
      "fix the vulnerability in auth.py",
      "there are several vulnerabilities to fix",
      "review the security hotspot",
      "review the security hotspots",
      "clean up this code smell",
      "clean up these code smells",
      "improve test COVERAGE",
    ]) {
      expect(mentionsSonar({ title: text, details: "" })).toBe(true);
    }
  });

  it("does not match an ordinary task", () => {
    expect(mentionsSonar({ title: "add a README", details: "add a README with setup steps" })).toBe(false);
  });
});

describe("makeSecurityTask", () => {
  it("adds the finding's message when missing from a security-lane task", () => {
    const finding: SonarIssue = {
      rule: "python:S8707",
      severity: "MAJOR",
      file: "nightlist/config.py",
      line: 42,
      message: "Refactor this function to reduce its cyclomatic complexity.",
    };
    const newTask = makeSecurityTask("app", finding);
    expect(newTask.message).toBe("Refactor this function to reduce its cyclomatic complexity.");
    expect(newTask.rule).toBe("python:S8707");
    expect(newTask.file).toBe("nightlist/config.py");
    expect(newTask.line).toBe(42);
  });
});

describe("builderStep fetching SonarQube findings for the brief", () => {
  it("fetches findings once when the task text mentions sonar and the repo has a project key", async () => {
    const sonar = makeFakeSonar(["OK"], [], [], {
      findings: [{ rule: "python:S1", severity: "CRITICAL", file: "a.py", line: 1, message: "vuln" }],
      failedConditions: [],
    });
    const crew = makeCrew({ sonar, sonarProjectKeys: { app: "app-key" } });
    await crew.deps.store.add([{ ...task("aa11"), title: "check why the SonarQube gate fails and fix it", details: "fix it" }]);
    const t = (await crew.deps.store.get("aa11"))!;

    await builderStep(crew.deps, t);

    expect(sonar.findingsCalls).toEqual([{ project: "app-key", limit: 10 }]);
    const briefText = readFileSync(join(crew.runsDir, "tasks", "aa11", "task.md"), "utf8");
    expect(briefText).toContain("## What SonarQube reports");
    expect(briefText).toContain("Tirion is offline");
    expect(briefText).toContain("python:S1 (CRITICAL) a.py:1");
  });

  it("makes no Sonar call for an ordinary task", async () => {
    const sonar = makeFakeSonar(["OK"], [], []);
    const crew = makeCrew({ sonar, sonarProjectKeys: { app: "app-key" } });
    await crew.deps.store.add([task("aa11")]);
    const t = (await crew.deps.store.get("aa11"))!;

    await builderStep(crew.deps, t);

    expect(sonar.findingsCalls).toEqual([]);
  });

  it("runs the task without the section and logs one line when the lookup fails", async () => {
    const sonar = makeFakeSonar(["OK"], [], []);
    sonar.findingsError = new Error("cannot reach sonarcloud.io");
    const crew = makeCrew({ sonar, sonarProjectKeys: { app: "app-key" } });
    await crew.deps.store.add([{ ...task("aa11"), title: "check the quality gate", details: "fix it" }]);
    const t = (await crew.deps.store.get("aa11"))!;

    const outcome = await builderStep(crew.deps, t);

    expect(outcome.ok).toBe(true);
    const briefText = readFileSync(join(crew.runsDir, "tasks", "aa11", "task.md"), "utf8");
    expect(briefText).not.toContain("What SonarQube reports");
    expect(crew.logText()).toContain("sonar findings lookup failed");
    expect(crew.logText()).not.toMatch(/token/i);
  });
});
