#!/usr/bin/env node
import { InMemorySandboxAdapter, startNodeEnvBondServer } from "./index.mjs";

const host = process.env.ENV_BOND_HOST || "127.0.0.1";
const port = Number(process.env.ENV_BOND_PORT || 8790);
const provider = process.env.ENV_BOND_PROVIDER || "memory-ts-bridge";

const srv = await startNodeEnvBondServer({
  adapter: new InMemorySandboxAdapter(provider),
  host,
  port,
});
console.log(JSON.stringify({ event: "env_bond_ts_ready", url: srv.url, provider }));
