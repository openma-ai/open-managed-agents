import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./index.css";
import {
  CodeModeBondPluginUi,
  EnvironmentBondPluginUi,
  McpBondPluginUi,
  OpenMatterBondPluginUi,
  ServerToolBondPluginUi,
  createApiKeyAuthPluginUi,
} from "./plugins/builtin.tsx";

function resolveApiBaseUrl(): string | undefined {
  const envUrl = (import.meta as { env?: Record<string, string | undefined> }).env
    ?.VITE_OPENMA_API_URL?.trim();
  if (typeof window !== "undefined") {
    const queryApi = new URLSearchParams(window.location.search).get("api")?.trim();
    if (queryApi) return queryApi;
  }
  if (!envUrl) return undefined;
  if (envUrl === "same-origin") {
    return typeof window !== "undefined" ? window.location.origin : "";
  }
  return envUrl;
}

function resolveApiKey(): string | undefined {
  if (typeof window !== "undefined") {
    const queryKey = new URLSearchParams(window.location.search).get("apiKey")?.trim();
    if (queryKey) return queryKey;
  }
  const envKey = (import.meta as { env?: Record<string, string | undefined> }).env
    ?.VITE_OPENMA_API_KEY?.trim();
  return envKey || undefined;
}

const authPlugin = createApiKeyAuthPluginUi(resolveApiKey());
const bondPlugins = [
  OpenMatterBondPluginUi,
  EnvironmentBondPluginUi,
  McpBondPluginUi,
  CodeModeBondPluginUi,
  ServerToolBondPluginUi,
];
const apiBaseUrl = resolveApiBaseUrl();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App authPlugin={authPlugin} bondPlugins={bondPlugins} apiBaseUrl={apiBaseUrl} />
  </StrictMode>,
);
