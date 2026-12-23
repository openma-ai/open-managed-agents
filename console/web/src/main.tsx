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

const authPlugin = createApiKeyAuthPluginUi();
const bondPlugins = [
  OpenMatterBondPluginUi,
  EnvironmentBondPluginUi,
  McpBondPluginUi,
  CodeModeBondPluginUi,
  ServerToolBondPluginUi,
];
const apiBaseUrl = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_OPENMA_API_URL;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App authPlugin={authPlugin} bondPlugins={bondPlugins} apiBaseUrl={apiBaseUrl} />
  </StrictMode>,
);
