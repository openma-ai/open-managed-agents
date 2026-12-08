import { randomUUID } from "node:crypto";
import { MySqlContainer, type StartedMySqlContainer } from "@testcontainers/mysql";
import { afterAll, beforeAll } from "vitest";
import type { NodeDatabase } from "@open-managed-agents/node-database";
import { openNodeDatabase } from "../src/database.js";
import { sandboxTokenStoreConformance } from "../../../packages/sandbox-gateway/test/sandbox-token-store-conformance";
import { sandboxTokenRaceConformance } from "../../../packages/sandbox-gateway/test/sandbox-token-race-conformance";
import { workTokenSqlConformance } from "../../../packages/environment-work-store-sql/test/work-token-conformance";
import { sandboxTokenHarness, workTokenHarness } from "./helpers/sandbox-token-sql";

let container: StartedMySqlContainer;
let database: NodeDatabase;

beforeAll(async () => {
  container = await new MySqlContainer("mysql:8.4").start();
  database = await openNodeDatabase({ kind: "mysql", url: container.getConnectionUri() });
}, 180_000);

afterAll(async () => {
  await database?.stop?.();
  await container?.stop();
}, 60_000);

const run = randomUUID().slice(0, 8);
const harness = sandboxTokenHarness(() => database.sql, run);
sandboxTokenStoreConformance("sandbox-gateway-sql (MySQL 8.4, migrated schema)", harness);
sandboxTokenRaceConformance("sandbox-gateway-sql (MySQL 8.4, migrated schema)", harness);
workTokenSqlConformance("environment-work-store-sql (MySQL 8.4, migrated schema)", workTokenHarness(() => database.sql, run));
