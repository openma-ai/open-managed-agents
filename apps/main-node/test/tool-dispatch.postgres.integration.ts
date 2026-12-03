import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll } from "vitest";
import { openNodeDatabase } from "../src/database";
import { toolDispatchSqlAuthorityConformance } from "../../../packages/managed-agents-adapters-sql/test/tool-dispatch-authority.shared";
import { registerDurableToolWorkerBackendChain } from "./helpers/durable-tool-worker-chain";

let container: StartedPostgreSqlContainer | undefined;
let connectionUri = "";
let database: Awaited<ReturnType<typeof openNodeDatabase>>;

beforeAll(async () => {
  const configured = process.env.OMA_TEST_POSTGRES_URL;
  if (!configured) container = await new PostgreSqlContainer("postgres:16-alpine").start();
  connectionUri = configured ?? container!.getConnectionUri();
  database = await openNodeDatabase({ kind: "postgres", url: connectionUri });
}, 180_000);

afterAll(async () => {
  await database?.stop?.();
  await container?.stop();
}, 60_000);

toolDispatchSqlAuthorityConformance("postgres", async (run) => {
  await run(database.sql);
});

registerDurableToolWorkerBackendChain("postgres", () => connectionUri, () => database.sql);
