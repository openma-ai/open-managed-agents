import { expect, it, vi } from "vitest";

vi.mock("@boxd-sh/sdk", () => { throw new Error("module missing"); });

it("names the SDK to install when it is missing", async () => {
  const { loadSdk } = await import("../src/boxd");
  await expect(loadSdk()).rejects.toThrow("boxd provider requires '@boxd-sh/sdk'");
});

it("loads the SDK through a specifier a bundler cannot resolve", async () => {
  // A literal import("@boxd-sh/sdk") lets esbuild bundle the optional SDK
  // into the Vercel Function; the specifier must be computed at runtime.
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/boxd.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/import\(\s*(?:\/\*[^*]*\*\/\s*)?["']@boxd-sh\/sdk["']/u);
});
