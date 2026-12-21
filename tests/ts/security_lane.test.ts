import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Config } from "../../orchestrator/config.ts";
import { makeSecurityLanePuller } from "../../orchestrator/main.ts";
import { PyKeyValueState } from "../../orchestrator/scheduler.ts";
import type { SonarIssue } from "../../orchestrator/types.ts";
import { makeCrew, makeFakeSonar } from "./helpers.ts";

const finding = (rule: string, file = "nightlist/config.py", line = 1): SonarIssue => ({
  rule,
  severity: "MAJOR",
  file,
  line,
  message: `fix ${rule}`,
});

function reposFile(dir: string, body: string): string {
  const file = join(dir, "repos.yaml");
  writeFileSync(file, `repos:\n${body}`);
  return file;
}

function config(file: string, overrides: Partial<Config> = {}): Config {
  return {
    root: process.cwd(),
    botToken: "",
    allowedUserId: "",
    nightStart: { hours: 22, minutes: 0 },
    nightStop: { hours: 6, minutes: 0 },
    minNightHours: 6,
    securityLaneMaxTasks: 12,
    morningReportAt: { hours: 9, minutes: 0 },
    timeoutSeconds: 60,
    runsDir: "runs",
    dataDir: "data",
    reposFile: file,
    ...overrides,
  };
}

const now = () => new Date("2026-12-21T00:00:00Z");

describe("makeSecurityLanePuller", () => {
  it("turns the next not-yet-queued backlog finding into a security task, deduped by id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightlist-seclane-"));
    const file = reposFile(dir, "  - name: lane-a\n    github: me/lane-a\n    sonar_project_key: key-a\n    security_lane: true\n");
    const crew = makeCrew({ sonar: makeFakeSonar(["OK"], [], [finding("S1"), finding("S2")]) }).deps;
    const state = new PyKeyValueState(join(dir, "security.json"));
    const pull = makeSecurityLanePuller(config(file), crew, state, now);

    const first = await pull();
    expect(first).toMatchObject({ repo: "lane-a", lane: "security", source: "sonar", rule: "S1" });
    await crew.store.add([first!]);

    // S1 is already queued for lane-a: the next pull moves on to S2, not the same finding again.
    const second = await pull();
    expect(second).toMatchObject({ repo: "lane-a", rule: "S2" });
    expect(second!.id).not.toBe(first!.id);
    await crew.store.add([second!]);

    // every backlog finding for the only security-lane repo is queued now.
    expect(await pull()).toBeNull();
  });

  it("rotates across security-lane repos", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightlist-seclane-rot-"));
    const file = reposFile(
      dir,
      "  - name: lane-a\n    github: me/lane-a\n    sonar_project_key: key-a\n    security_lane: true\n" +
        "  - name: lane-b\n    github: me/lane-b\n    sonar_project_key: key-b\n    security_lane: true\n",
    );
    const crew = makeCrew({ sonar: makeFakeSonar(["OK"], [], [finding("S1")]) }).deps;
    const state = new PyKeyValueState(join(dir, "security.json"));
    const pull = makeSecurityLanePuller(config(file), crew, state, now);

    const first = await pull();
    expect(first!.repo).toBe("lane-a");
    await crew.store.add([first!]);

    const second = await pull();
    expect(second!.repo).toBe("lane-b");
  });

  it("stops once SECURITY_LANE_MAX_TASKS is reached for the night, respecting shouldStop upstream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightlist-seclane-cap-"));
    const file = reposFile(dir, "  - name: lane-a\n    github: me/lane-a\n    sonar_project_key: key-a\n    security_lane: true\n");
    const crew = makeCrew({ sonar: makeFakeSonar(["OK"], [], [finding("S1")]) }).deps;
    const state = new PyKeyValueState(join(dir, "security.json"));
    await state.set("count.2026-12-21", 12);
    const pull = makeSecurityLanePuller(config(file, { securityLaneMaxTasks: 12 }), crew, state, now);

    expect(await pull()).toBeNull();
  });

  it("skips a repo with no SonarQube project key and moves on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightlist-seclane-noproj-"));
    const file = reposFile(
      dir,
      "  - name: lane-noproj\n    github: me/lane-noproj\n    security_lane: true\n" +
        "  - name: lane-a\n    github: me/lane-a\n    sonar_project_key: key-a\n    security_lane: true\n",
    );
    const crew = makeCrew({ sonar: makeFakeSonar(["OK"], [], [finding("S1")]) }).deps;
    const state = new PyKeyValueState(join(dir, "security.json"));
    const pull = makeSecurityLanePuller(config(file), crew, state, now);

    const first = await pull();
    expect(first!.repo).toBe("lane-a");
  });
});
