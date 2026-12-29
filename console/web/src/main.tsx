import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./index.css";
import {
  CodeModeBondPluginUi,
  EnvironmentBondPluginUi,
  HarborEvalsBondPluginUi,
  McpBondPluginUi,
  OpenMatterBondPluginUi,
  ServerToolBondPluginUi,
  createApiKeyAuthPluginUi,
  createBffCookieAuthPluginUi,
  createOidcCookieAuthPluginUi,
} from "./plugins/builtin.tsx";
import type { AuthPluginUi } from "./plugins/types.ts";

function envVar(key: string): string | undefined {
  return (import.meta as { env?: Record<string, string | undefined> }).env?.[key]?.trim() || undefined;
}

function queryParam(key: string): string | undefined {
  if (typeof window === "undefined") return undefined;
  return new URLSearchParams(window.location.search).get(key)?.trim() || undefined;
}

function resolveApiBaseUrl(): string | undefined {
  const queryApi = queryParam("api");
  if (queryApi) return queryApi;
  const envUrl = envVar("VITE_OPENMA_API_URL");
  if (!envUrl) return undefined;
  if (envUrl === "same-origin") {
    return typeof window !== "undefined" ? window.location.origin : "";
  }
  return envUrl;
}

function resolveAuthPlugin(apiBaseUrl?: string): AuthPluginUi {
  const mode = (queryParam("auth") ?? envVar("VITE_OPENMA_AUTH_MODE") ?? "apikey").toLowerCase();
  const workspaceId = queryParam("workspace") ?? envVar("VITE_OPENMA_WORKSPACE") ?? "default";

  if (mode === "oidc") {
    return createOidcCookieAuthPluginUi(
      queryParam("oidcIssuer") ?? envVar("VITE_OPENMA_OIDC_ISSUER") ?? "https://auth.example.com",
      queryParam("oidcClientId") ?? envVar("VITE_OPENMA_OIDC_CLIENT_ID") ?? "openma-console",
      {
        initialToken: queryParam("token") ?? envVar("VITE_OPENMA_OIDC_TOKEN"),
        workspaceId,
      },
    );
  }

  if (mode === "bff" || mode === "cookie") {
    return createBffCookieAuthPluginUi({
      baseUrl: queryParam("bff") ?? envVar("VITE_OPENMA_BFF_URL") ?? apiBaseUrl ?? "",
      sessionPath: envVar("VITE_OPENMA_BFF_SESSION_PATH"),
      signInPath: envVar("VITE_OPENMA_BFF_SIGNIN_PATH"),
      signOutPath: envVar("VITE_OPENMA_BFF_SIGNOUT_PATH"),
      workspaceId,
    });
  }

  const apiKey = queryParam("apiKey") ?? envVar("VITE_OPENMA_API_KEY") ?? "oma_dev_local";
  return createApiKeyAuthPluginUi(apiKey, workspaceId);
}

const apiBaseUrl = resolveApiBaseUrl();
const authPlugin = resolveAuthPlugin(apiBaseUrl);
const bondPlugins = [
  OpenMatterBondPluginUi,
  EnvironmentBondPluginUi,
  McpBondPluginUi,
  CodeModeBondPluginUi,
  ServerToolBondPluginUi,
  HarborEvalsBondPluginUi,
];

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App authPlugin={authPlugin} bondPlugins={bondPlugins} apiBaseUrl={apiBaseUrl} />
  </StrictMode>,
);
