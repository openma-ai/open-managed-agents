import { expect, test } from "@playwright/test";
import { startConsoleE2EHarness } from "../server-harness.mjs";

let harness;

async function authenticateInConsole(page) {
  const badge = page.getByTestId("auth-badge-authenticated");
  if (await badge.isVisible().catch(() => false)) {
    return;
  }
  const authBtn = page.getByTestId("auth-btn-authenticate");
  await expect(authBtn).toBeVisible();
  await authBtn.click();

  const popover = page.getByTestId("auth-popover-apikey");
  if (await popover.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await popover.getByRole("button", { name: /Apply Key/i }).click();
  }
  await expect(badge).toBeVisible();
}

test.describe.serial("OpenMA v2 Console Real Browser E2E", () => {
  test.beforeAll(async () => {
    harness = await startConsoleE2EHarness();
  });

  test.afterAll(async () => {
    if (harness) {
      await harness.stop();
    }
  });

  test("authenticates, creates agent & session, streams live SSE turn, navigates all routes, persists across reload, and purges on sign-out", async ({
    page,
  }) => {
    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    // 1. Load Console against real SQLite openma-host
    await page.goto(harness.consoleUrl(), { waitUntil: "networkidle" });
    await expect(page.getByRole("navigation", { name: "Console routes" })).toBeVisible();
    await expect(page.getByText("Stream · Disconnected")).toBeVisible();

    // Authenticate via built-in API Key AuthPluginUi
    await authenticateInConsole(page);

    // 2. Navigate to Agents and create a real Agent backed by local-demo
    await page.getByRole("navigation", { name: "Console routes" }).getByRole("button", { name: /^Agents/ }).click();
    await expect(page.getByRole("heading", { name: /Agents & Versioned Specs/i })).toBeVisible();

    await page.getByRole("button", { name: /New Agent/i }).click();
    await page.getByPlaceholder("Shielded Code Reviewer").fill("Playwright Shielded Agent");
    await page.getByLabel("Provider").fill("local-demo");
    await page.getByLabel("Model").fill("local-demo-v2");
    await page.getByRole("button", { name: "Create Agent" }).click();

    await expect(page.getByRole("cell", { name: "Playwright Shielded Agent" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "local-demo / local-demo-v2" })).toBeVisible();

    // 3. Switch back to Sessions, create a real Session, connect live SSE, and submit a prompt
    await page.getByRole("navigation", { name: "Console routes" }).getByRole("button", { name: /^Sessions/ }).click();
    await page.getByRole("button", { name: "New", exact: true }).click();

    // Wait for session ID to update from sess_v2_demo to real server-minted sess_...
    await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText(/sess_(?!v2_demo)/);

    // New session controller starts unauthenticated -> re-bind auth from shared plugin, then connect SSE
    await authenticateInConsole(page);
    await page.getByRole("button", { name: /^Connect/ }).first().click();
    await expect(page.getByText("Stream · Live")).toBeVisible();

    // Submit real prompt and verify both user prompt and live local-demo assistant response arrive over SSE
    const promptText = "Verify live SSE turn from Playwright Chromium";
    const composer = page.getByPlaceholder(/Send a message/i);
    await expect(composer).toBeEnabled();
    await composer.fill(promptText);
    await page.locator('button[data-session-composer-action="true"]').click();

    await expect(page.getByText(promptText, { exact: true })).toBeVisible();
    await expect(page.getByText(/Local v2 Shielded POMDP/i)).toBeVisible({ timeout: 15_000 });
    // Wait for Trace event count to include at least user.message + agent.message (or session.status_idle)
    const traceTab = page.getByRole("tab", { name: /^Trace \(\d+\)$/ });
    await expect(async () => {
      const label = (await traceTab.textContent()) || "";
      const match = label.match(/Trace \((\d+)\)/);
      const count = match ? Number(match[1]) : 0;
      expect(count).toBeGreaterThanOrEqual(2);
    }).toPass({ timeout: 15_000 });

    // Switch to Trace tab and verify server-authoritative (thread_id, thread_seq) cursor rows
    await traceTab.click();
    await expect(page.getByRole("cell", { name: "main#1", exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: "user.message", exact: true }).first()).toBeVisible();
    await expect(page.getByRole("cell", { name: "agent.message", exact: true }).first()).toBeVisible({ timeout: 15_000 });

    // 4. Open Session Inspector drawer & verify telemetry + all Bond panels render
    await page.getByRole("button", { name: "Inspector" }).click();
    const inspector = page.getByRole("complementary", { name: "Session inspector" });
    await expect(inspector).toBeVisible();
    await expect(inspector.getByText("Session Telemetry")).toBeVisible();
    await expect(inspector.getByText("Auth & OIDC/JWKS Diagnostics")).toBeVisible();
    await expect(inspector.getByText("Thread Lifecycle Actions")).toBeVisible();
    await inspector.getByRole("button", { name: /Collapse inspector/i }).click();
    await expect(inspector).toBeHidden();

    // 5. Navigate across all Core Kernel resource routes and all 6 Bond Plugin routes
    const nav = page.getByRole("navigation", { name: "Console routes" });
    const kernelRoutes = [
      { label: /^Environments/, heading: /Environments/i },
      { label: /^Workflow Runs/, heading: /Workflow Runs/i },
      { label: /^Memory Stores/, heading: /Memory Stores/i },
      { label: /^Credential Vaults/, heading: /Credential Vaults/i },
      { label: /^Skills/, heading: /Skills/i },
      { label: /^Files/, heading: /Workspace Files|Files/i },
      { label: /^Usage & Governance/, heading: /Usage/i },
    ];
    for (const r of kernelRoutes) {
      await nav.getByRole("button", { name: r.label }).first().click();
      await expect(page.getByRole("heading", { level: 1 })).toContainText(r.heading);
    }

    const bondRoutes = [
      /^Channels \(Matter\)/,
      /^MCP Discovery/,
      /^Code Mode \(Durable\)/,
      /^Server Tools/,
      /^Harbor Evals/,
    ];
    for (const label of bondRoutes) {
      await nav.getByRole("button", { name: label }).first().click();
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    }

    // 6. Reload persistence: verify created SQLite agent survives full browser reload
    await page.reload({ waitUntil: "networkidle" });
    await authenticateInConsole(page);
    await nav.getByRole("button", { name: /^Agents/ }).click();
    await expect(page.getByRole("cell", { name: "Playwright Shielded Agent" })).toBeVisible();

    // 7. Sign-out credential & resource purge (INV-S22)
    await page.getByTestId("auth-badge-authenticated").click();
    await expect(page.getByTestId("auth-btn-signout")).toBeVisible();
    await page.getByTestId("auth-btn-signout").click();
    await expect(page.getByTestId("auth-btn-authenticate")).toBeVisible();
    await expect(page.getByRole("cell", { name: "Playwright Shielded Agent" })).toHaveCount(0);

    expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join("; ")}`).toEqual([]);
    expect(consoleErrors, `Unexpected browser console errors: ${consoleErrors.join("; ")}`).toEqual([]);
  });

  test("renders pluggable OIDC PKCE and BFF Cookie AuthPlugin UIs cleanly with fail-closed unauthenticated state", async ({
    page,
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto(
      harness.consoleUrl({
        auth: "oidc",
        oidcIssuer: "https://sso.openma.ai",
        oidcClientId: "openma-console-e2e",
      }),
      { waitUntil: "networkidle" },
    );
    await expect(page.getByTestId("auth-plugin-oidc")).toBeVisible();
    await expect(page.getByText("Stream · Disconnected")).toBeVisible();
    await expect(page.getByPlaceholder(/Send a message/i)).toBeDisabled();

    await page.goto(
      harness.consoleUrl({
        auth: "bff",
      }),
      { waitUntil: "networkidle" },
    );
    await expect(page.getByTestId("auth-plugin-bff")).toBeVisible();
    await expect(page.getByText("Stream · Disconnected")).toBeVisible();
    await expect(page.getByPlaceholder(/Send a message/i)).toBeDisabled();

    expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join("; ")}`).toEqual([]);
  });
});
