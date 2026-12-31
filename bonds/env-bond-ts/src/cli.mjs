#!/usr/bin/env node
/**
 * Standalone OpenMA Environment Bond Sidecar CLI (`--env-bond-url http://127.0.0.1:8790`).
 *
 * Selects a real production SandboxAdapter via `ENV_BOND_PROVIDER`:
 *   - `memory`  (default): zero-dep reference `InMemorySandboxAdapter`
 *   - `docker`  : real local Docker container sandbox (`DockerSandboxAdapter`, zero npm deps)
 *   - `mabox`   : real Mabox microVM HTTP client (`MABOX_API_URL`, `MABOX_API_KEY`, zero npm deps)
 *   - `e2b`     : real E2B SDK (`E2B_API_KEY`, dynamically imports `e2b` when installed)
 *   - `daytona` : real Daytona SDK (`DAYTONA_API_KEY`, dynamically imports `@daytonaio/sdk`)
 */
import {
  DaytonaSandboxAdapter,
  DockerSandboxAdapter,
  E2BSandboxAdapter,
  InMemorySandboxAdapter,
  MaboxHttpClient,
  MaboxSandboxAdapter,
  startNodeEnvBondServer,
} from "./index.mjs";

const host = process.env.ENV_BOND_HOST || "127.0.0.1";
const port = Number(process.env.ENV_BOND_PORT || 8790);
const provider = (process.env.ENV_BOND_PROVIDER || "memory").trim().toLowerCase();

async function resolveAdapter() {
  switch (provider) {
    case "docker":
      return new DockerSandboxAdapter({
        defaultImage: process.env.ENV_BOND_DOCKER_IMAGE || "ubuntu:24.04",
        useBuildx: process.env.ENV_BOND_DOCKER_BUILDX === "1",
        isolatedNetwork: process.env.ENV_BOND_DOCKER_ISOLATED_NETWORK || "",
        unsupportedLimitedNetworking:
          process.env.OPENMA_UNSUPPORTED_LIMITED_NETWORKING || "fail_closed",
      });
    case "mabox": {
      const baseUrl = process.env.MABOX_API_URL;
      if (!baseUrl) throw new Error("ENV_BOND_PROVIDER=mabox requires MABOX_API_URL");
      const client = new MaboxHttpClient({
        baseUrl,
        apiKey: process.env.MABOX_API_KEY,
        tenant: process.env.MABOX_TENANT || "default",
      });
      return new MaboxSandboxAdapter({
        client,
        tenant: process.env.MABOX_TENANT || "default",
        defaultImage: process.env.MABOX_DEFAULT_IMAGE || "openma-base:latest",
      });
    }
    case "e2b": {
      const sdk = await import("e2b");
      return new E2BSandboxAdapter({
        sdk,
        apiKey: process.env.E2B_API_KEY,
        defaultTemplate: process.env.E2B_TEMPLATE || "base",
      });
    }
    case "daytona": {
      const mod = await import("@daytonaio/sdk");
      const DaytonaCtor = mod.Daytona ?? mod.default;
      const client = new DaytonaCtor({
        apiKey: process.env.DAYTONA_API_KEY,
        apiUrl: process.env.DAYTONA_API_URL,
      });
      return new DaytonaSandboxAdapter({ client, Image: mod.Image });
    }
    case "memory":
    case "memory-ts-bridge":
    default:
      return new InMemorySandboxAdapter(provider || "memory-ts-bridge", {
        sandboxNativeAvailable: process.env.ENV_BOND_SANDBOX_NATIVE === "1",
        buildkitAvailable: process.env.ENV_BOND_BUILDKIT !== "0",
      });
  }
}

const adapter = await resolveAdapter();
const workerAuth = process.env.OPENMA_WORKER_HMAC_KEY
  ? {
      signingKey: process.env.OPENMA_WORKER_HMAC_KEY.trim(),
      previousSigningKey: process.env.OPENMA_WORKER_HMAC_PREV_KEY?.trim() || undefined,
    }
  : null;
const srv = await startNodeEnvBondServer({ adapter, workerAuth, host, port });
console.log(
  JSON.stringify({
    event: "env_bond_ts_ready",
    url: srv.url,
    provider: adapter.providerName,
    worker_vault_auth: Boolean(workerAuth),
    egress_capabilities: adapter.egressCapabilities ?? {},
    capabilities: adapter.capabilities ?? {},
  }),
);
