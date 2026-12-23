import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./index.css";
import {
  EnvironmentBondPluginUi,
  OpenMatterBondPluginUi,
  createApiKeyAuthPluginUi,
} from "./plugins/builtin.tsx";

const authPlugin = createApiKeyAuthPluginUi();
const bondPlugins = [OpenMatterBondPluginUi, EnvironmentBondPluginUi];

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App authPlugin={authPlugin} bondPlugins={bondPlugins} />
  </StrictMode>,
);
