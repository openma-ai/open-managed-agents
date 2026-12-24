import { describe, expect, it } from "vitest";
import { executeBashTool, MAX_TOOL_RESULT_CHARS, ToolFailureError, truncateResult, type SandboxPort } from "../src/sandbox-local-tools";

describe("sandbox tool text", () => {
  it("replaces NUL in stdout but preserves literal escapes, valid Unicode and whitespace", async () => {
    const sandbox = { exec: async () => "a\0b\\u0000 温度😀\n" } as SandboxPort;
    expect(await executeBashTool(sandbox, { command: "example" })).toBe("a\uFFFDb\\u0000 温度😀\n");
  });

  it("does not leave an unpaired surrogate at the truncation boundary", () => {
    const prefix = "a".repeat(MAX_TOOL_RESULT_CHARS - 1);
    expect(truncateResult(prefix + "😀end")).toBe(
      prefix + "\uFFFD\n...(truncated, total " + (prefix.length + 5) + " chars)",
    );
    const fits = prefix.slice(1) + "😀";
    expect(truncateResult(fits)).toBe(fits);
  });

  it("also handles invalid text in error details", () => {
    expect(new ToolFailureError("failed\0\uDC00").message).toBe("failed\uFFFD\uFFFD");
  });
});
