import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

async function main() {
  const vite = await createServer({
    root: WEB_ROOT,
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "error",
  });

  try {
    const [{ App }, builtin] = await Promise.all([
      vite.ssrLoadModule("/src/App.tsx"),
      vite.ssrLoadModule("/src/plugins/builtin.tsx"),
    ]);

    const bondPlugins = [
      builtin.OpenMatterBondPluginUi,
      builtin.EnvironmentBondPluginUi,
      builtin.McpBondPluginUi,
      builtin.CodeModeBondPluginUi,
      builtin.ServerToolBondPluginUi,
      builtin.HarborEvalsBondPluginUi,
    ];

    const scenarios = [
      {
        name: "API Key AuthPluginUi",
        authPlugin: builtin.createApiKeyAuthPluginUi("oma_e2e_key", "ws_console"),
        expectedTestId: "auth-plugin-apikey",
        expectedButton: "Authenticate (API Key)",
      },
      {
        name: "OIDC PKCE AuthPluginUi",
        authPlugin: builtin.createOidcCookieAuthPluginUi(
          "https://sso.openma.ai",
          "openma-console",
          { workspaceId: "ws_oidc" },
        ),
        expectedTestId: "auth-plugin-oidc",
        expectedButton: "Sign in (OIDC)",
      },
      {
        name: "BFF HttpOnly Cookie AuthPluginUi",
        authPlugin: builtin.createBffCookieAuthPluginUi({
          baseUrl: "https://bff.openma.ai",
          workspaceId: "ws_cookie",
        }),
        expectedTestId: "auth-plugin-bff",
        expectedButton: "Sign in (Cookie BFF)",
      },
    ];

    for (const sc of scenarios) {
      const html = renderToStaticMarkup(
        React.createElement(App, {
          authPlugin: sc.authPlugin,
          bondPlugins,
        }),
      );

      // Core shell navigation routes & Bond slots must render cleanly for EVERY auth plugin!
      for (const expectedText of [
        "OpenMA",
        "Sessions",
        "Agents",
        "Environments",
        "Workflow Runs",
        "Memory Stores",
        "Credential Vaults",
        "Skills",
        "Files",
        "Usage &amp; Governance",
        "Channels (Matter)",
        "MCP Discovery",
        "Code Mode (Durable)",
        "Server Tools",
        "Harbor Evals",
        sc.expectedTestId,
        sc.expectedButton,
      ]) {
        assert.ok(
          html.includes(expectedText),
          `[${sc.name}] rendered Console HTML missing expected marker '${expectedText}'`,
        );
      }

      // Bond pages and session panels must also render cleanly with zero runtime exceptions
      for (const bond of bondPlugins) {
        const pageHtml = renderToStaticMarkup(React.createElement(() => bond.renderPage()));
        const panelHtml = renderToStaticMarkup(
          React.createElement(() => bond.renderSessionPanel("sess_ssr_1")),
        );
        assert.ok(pageHtml.length > 80, `Bond page ${bond.descriptor.id} rendered empty`);
        assert.ok(panelHtml.includes("sess_ssr_1"), `Bond panel ${bond.descriptor.id} missing sessionId`);
      }
    }

    console.log(
      `OK Console Web E2E SSR verified | auth_plugins=3 (apikey,oidc_pkce,bff_cookie) | bond_plugins=${bondPlugins.length} | routes=10`,
    );
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error("CONSOLE WEB E2E FAILED:", err);
  process.exit(1);
});
