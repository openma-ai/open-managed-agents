import { randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll } from "vitest";
import type { NodeDatabase } from "@open-managed-agents/node-database";
import { openNodeDatabase } from "../src/database.js";
import { sandboxTokenStoreConformance } from "../../../packages/sandbox-gateway/test/sandbox-token-store-conformance";
import { sandboxTokenRaceConformance } from "../../../packages/sandbox-gateway/test/sandbox-token-race-conformance";
import { workTokenSqlConformance } from "../../../packages/environment-work-store-sql/test/work-token-conformance";
import { sandboxTokenHarness, workTokenHarness } from "./helpers/sandbox-token-sql";

let container: StartedPostgreSqlContainer;
let database: NodeDatabase;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  database = await openNodeDatabase({ kind: "postgres", url: container.getConnectionUri() });
}, 180_000);

afterAll(async () => {
  await database?.stop?.();
  await container?.stop();
}, 60_000);

const run = randomUUID().slice(0, 8);
const harness = sandboxTokenHarness(() => database.sql, run);
sandboxTokenStoreConformance("sandbox-gateway-sql (PostgreSQL 16, migrated schema)", harness);
sandboxTokenRaceConformance("sandbox-gateway-sql (PostgreSQL 16, migrated schema)", harness);
workTokenSqlConformance("environment-work-store-sql (PostgreSQL 16, migrated schema)", workTokenHarness(() => database.sql, run));
