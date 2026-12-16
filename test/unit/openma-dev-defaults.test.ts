/**
 * Regression guard for #411 — shipped hosted defaults must not fall back to
 * `openma.dev`.
 *
 * The hosted product lives on `openma.ai` (`https://app.openma.ai` for
 * Console + API, `https://openma.ai` for marketing). This guards every
 * user-facing and ops-script surface that ships defaults:
 *
 *   - `apps/console/index.html` — canonical / Open Graph / Twitter card URLs.
 *   - `DEFAULT_EMAIL_FROM` (`apps/main/src/auth-config.ts`) and
 *     `DEFAULT_FROM` (`packages/email/src/index.ts`) — default auth email sender.
 *   - `@openma/cli` (`packages/cli/src/profile.ts`, `README.md`, `package.json`)
 *     — CLI API & `oma auth login` default host (`https://app.openma.ai`).
 *   - `@openma/sdk` (`packages/sdk/src/index.ts`, `README.md`, `package.json`)
 *     — SDK default `baseURL` (`https://app.openma.ai`).
 *   - Ops/eval helper scripts (`scripts/linear-oauth-app-create.sh`,
 *     `rl/tasks/terminal-bench/run-cloud.ts`, `test/eval/observe-async.sh`).
 *
 * Deliberately NOT asserted here: ops-owned Wrangler `custom_domain` /
 * `INTEGRATIONS_ORIGIN` / `GATEWAY_ORIGIN` and `*.staging.openma.dev` hosts,
 * sister project `matter.openma.dev` links, historical archives/SEO research
 * records, and `LEGACY_AVATAR_BASE_URL` backwards-compat recognition.
 */
import { describe, expect, it } from "vitest";

import { DEFAULT_EMAIL_FROM } from "../../apps/main/src/auth-config";
import { DEFAULT_FROM } from "../../packages/email/src/index";
import {
  DEFAULT_API_BASE_URL,
  buildCliLoginUrl,
  resolveLoginBaseUrl,
} from "../../packages/cli/src/profile";
// `?raw` inlines files at transform time. The Cloudflare test pool sandboxes
// `node:fs` to a few writable dirs, so workspace files are not read from disk.
import consoleIndexHtml from "../../apps/console/index.html?raw";
import cliPackageJson from "../../packages/cli/package.json?raw";
import cliReadme from "../../packages/cli/README.md?raw";
import sdkIndexSource from "../../packages/sdk/src/index.ts?raw";
import sdkPackageJson from "../../packages/sdk/package.json?raw";
import sdkReadme from "../../packages/sdk/README.md?raw";
import linearOAuthScript from "../../scripts/linear-oauth-app-create.sh?raw";
import terminalBenchRunCloud from "../../rl/tasks/terminal-bench/run-cloud.ts?raw";
import observeAsyncScript from "../eval/observe-async.sh?raw";

describe("hosted openma.dev leftovers", () => {
  it("keeps the console bootstrap metadata on openma.ai", () => {
    expect(consoleIndexHtml).not.toContain("openma.dev");
    expect(consoleIndexHtml).toContain("https://app.openma.ai/");
  });

  it("keeps the auth email defaults on openma.ai", () => {
    expect(DEFAULT_EMAIL_FROM).not.toContain("openma.dev");
    expect(DEFAULT_EMAIL_FROM).toBe("openma <noreply@openma.ai>");
    expect(DEFAULT_FROM).not.toContain("openma.dev");
    expect(DEFAULT_FROM).toBe("openma <noreply@openma.ai>");
  });

  it("keeps shipped @openma/cli defaults and metadata on app.openma.ai / openma.ai", () => {
    expect(DEFAULT_API_BASE_URL).toBe("https://app.openma.ai");
    expect(resolveLoginBaseUrl()).toBe("https://app.openma.ai");
    expect(
      new URL(
        buildCliLoginUrl({
          callback: "http://127.0.0.1:19501/callback",
          state: "state",
          hostname: "host",
        }),
      ).origin,
    ).toBe("https://app.openma.ai");
    expect(cliReadme).not.toContain("openma.dev");
    expect(cliReadme).toContain("https://app.openma.ai");
    expect(cliPackageJson).not.toContain("openma.dev");
    expect(cliPackageJson).toContain('"homepage": "https://openma.ai"');
  });

  it("keeps shipped @openma/sdk defaults and metadata on app.openma.ai / openma.ai", () => {
    expect(sdkIndexSource).not.toContain("openma.dev");
    expect(sdkIndexSource).toContain("https://app.openma.ai");
    expect(sdkReadme).not.toContain("openma.dev");
    expect(sdkReadme).toContain("https://app.openma.ai");
    expect(sdkPackageJson).not.toContain("openma.dev");
    expect(sdkPackageJson).toContain('"homepage": "https://openma.ai"');
  });

  it("keeps ops and eval helper script defaults on openma.ai hosts", () => {
    expect(linearOAuthScript).not.toContain("openma.dev");
    expect(linearOAuthScript).toContain('DEVELOPER_URL="https://openma.ai"');
    expect(terminalBenchRunCloud).not.toContain("openma.dev");
    expect(terminalBenchRunCloud).toContain('"https://app.openma.ai"');
    expect(observeAsyncScript).not.toContain("openma.dev");
    expect(observeAsyncScript).toContain("https://app.openma.ai");
  });
});
