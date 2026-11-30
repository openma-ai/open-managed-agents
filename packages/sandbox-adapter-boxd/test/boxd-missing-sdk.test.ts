import { expect, it, vi } from "vitest";

vi.mock("@boxd-sh/sdk", () => { throw new Error("module missing"); });

it("names the SDK to install when it is missing", async () => {
  const { sandboxFactory } = await import("../src/boxd");
  await expect(sandboxFactory({ sessionId: "s", workdir: "/tmp" }, { BOXD_API_KEY: "key" }))
    .rejects.toThrow("boxd provider requires '@boxd-sh/sdk'");
});
