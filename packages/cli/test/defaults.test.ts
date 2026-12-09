import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_API_BASE_URL,
  buildCliLoginUrl,
  resolveApiBaseUrl,
  resolveLoginBaseUrl,
} from "../src/profile.js";

const execFileAsync = promisify(execFile);
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const readmePath = fileURLToPath(new URL("../README.md", import.meta.url));
const manifestPath = fileURLToPath(new URL("../package.json", import.meta.url));

describe("CLI hosted default URLs (#411)", () => {
  it("points DEFAULT_API_BASE_URL at the live Console/API host, not openma.dev or marketing apex", () => {
    expect(DEFAULT_API_BASE_URL).toBe("https://app.openma.ai");
    expect(DEFAULT_API_BASE_URL).not.toContain("openma.dev");
    expect(DEFAULT_API_BASE_URL).not.toBe("https://openma.ai");
    expect(DEFAULT_API_BASE_URL).not.toContain("api.openma.");
  });

  it("resolves oma auth login base URL with flag > env > live default and ignores blank values", () => {
    expect(resolveLoginBaseUrl()).toBe("https://app.openma.ai");
    expect(resolveLoginBaseUrl({ envBaseUrl: "" })).toBe("https://app.openma.ai");
    expect(resolveLoginBaseUrl({ envBaseUrl: "   " })).toBe("https://app.openma.ai");
    expect(resolveLoginBaseUrl({ baseUrlFlag: "   ", envBaseUrl: "https://selfhost.example/" })).toBe(
      "https://selfhost.example",
    );
    expect(
      resolveLoginBaseUrl({
        baseUrlFlag: "https://flag.example///",
        envBaseUrl: "https://env.example",
      }),
    ).toBe("https://flag.example");
  });

  it("resolves API base URL with flag > OMA_BASE_URL > stored > default", () => {
    expect(resolveApiBaseUrl()).toBe("https://app.openma.ai");
    expect(resolveApiBaseUrl({ storedBaseUrl: "https://stored.example/" })).toBe(
      "https://stored.example",
    );
    expect(
      resolveApiBaseUrl({
        envBaseUrl: "https://env.example/",
        storedBaseUrl: "https://stored.example/",
      }),
    ).toBe("https://env.example");
    expect(
      resolveApiBaseUrl({
        envBaseUrl: "   ",
        storedBaseUrl: "https://stored.example/",
      }),
    ).toBe("https://stored.example");
    expect(
      resolveApiBaseUrl({
        baseUrlFlag: "https://flag.example/",
        envBaseUrl: "https://env.example/",
        storedBaseUrl: "https://stored.example/",
      }),
    ).toBe("https://flag.example");
  });

  it("builds the browser /cli/login URL against https://app.openma.ai by default", () => {
    const defaultUrl = new URL(
      buildCliLoginUrl({
        callback: "http://127.0.0.1:19501/callback",
        state: "nonce123",
        hostname: "devbox",
      }),
    );
    expect(defaultUrl.origin).toBe("https://app.openma.ai");
    expect(defaultUrl.pathname).toBe("/cli/login");
    expect(defaultUrl.searchParams.get("callback")).toBe("http://127.0.0.1:19501/callback");
    expect(defaultUrl.searchParams.get("state")).toBe("nonce123");
    expect(defaultUrl.searchParams.get("hostname")).toBe("devbox");
    expect(defaultUrl.searchParams.get("tenant")).toBeNull();

    const customUrl = new URL(
      buildCliLoginUrl({
        baseUrl: "https://selfhost.example/",
        callback: "http://127.0.0.1:19502/callback",
        state: "nonce456",
        hostname: "devbox",
        tenant: "tn_123",
      }),
    );
    expect(customUrl.origin).toBe("https://selfhost.example");
    expect(customUrl.pathname).toBe("/cli/login");
    expect(customUrl.searchParams.get("tenant")).toBe("tn_123");
  });

  it("advertises https://app.openma.ai in `oma --help` with no openma.dev leftovers", async () => {
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", entry, "--help"]);
    expect(stdout).toContain("OMA_BASE_URL   API base (default: https://app.openma.ai)");
    expect(stdout).not.toContain("openma.dev");
  });

  it("keeps CLI README and package manifest on openma.ai hosts", () => {
    const readme = readFileSync(readmePath, "utf8");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { homepage?: string };
    expect(readme).not.toContain("openma.dev");
    expect(readme).toContain("https://app.openma.ai");
    expect(readme).toContain("oma auth login");
    expect(manifest.homepage).toBe("https://openma.ai");
  });
});
