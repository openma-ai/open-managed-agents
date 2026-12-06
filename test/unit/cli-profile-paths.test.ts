import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { currentProfile, DEFAULT_API_BASE_URL } from "../../packages/cli/src/profile";

describe("currentProfile() — OMA_PROFILE validation", () => {
  const ORIGINAL = process.env.OMA_PROFILE;
  beforeEach(() => {
    delete process.env.OMA_PROFILE;
  });
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.OMA_PROFILE;
    else process.env.OMA_PROFILE = ORIGINAL;
  });

  it("defaults to empty profile and hosted API base URL", () => {
    expect(currentProfile()).toBe("");
    expect(DEFAULT_API_BASE_URL).toBe("https://app.openma.ai");
  });

  it("accepts lowercase slug profiles and trims surrounding whitespace", () => {
    process.env.OMA_PROFILE = "  staging-1  ";
    expect(currentProfile()).toBe("staging-1");
  });

  it("treats empty / whitespace-only OMA_PROFILE as default", () => {
    process.env.OMA_PROFILE = "";
    expect(currentProfile()).toBe("");
    process.env.OMA_PROFILE = "   ";
    expect(currentProfile()).toBe("");
  });

  it("rejects invalid profile slugs at parse time", () => {
    for (const bad of [
      "Staging",
      "stag ing",
      "stag.ing",
      "stag/ing",
      "../etc",
      "-leading",
      "trailing-",
      "way-too-long-".repeat(5),
    ]) {
      process.env.OMA_PROFILE = bad;
      expect(() => currentProfile(), `should reject "${bad}"`).toThrow(/not a valid profile slug/);
    }
  });
});
