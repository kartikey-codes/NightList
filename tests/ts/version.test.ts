import { describe, expect, it } from "vitest";
import { VERSION } from "../../orchestrator/version.ts";

describe("orchestrator", () => {
  it("has a version", () => {
    expect(VERSION).toBe("0.1.0");
  });
});
