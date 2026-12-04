import { MySqlContainer, type StartedMySqlContainer } from "@testcontainers/mysql";
import { afterAll, beforeAll } from "vitest";
import { openNodeDatabase } from "../src/database";
import { toolDispatchSqlAuthorityConformance } from "../../../packages/managed-agents-adapters-sql/test/tool-dispatch-authority.shared";
import { registerDurableToolWorkerBackendChain } from "./helpers/durable-tool-worker-chain";

let container: StartedMySqlContainer | undefined;
let connectionUri = "";
let database: Awaited<ReturnType<typeof openNodeDatabase>>;

beforeAll(async () => {
  const configured = process.env.OMA_TEST_MYSQL_URL;
  if (!configured) container = await new MySqlContainer("mysql:8.4").start();
  connectionUri = configured ?? container!.getConnectionUri();
  database = await openNodeDatabase({ kind: "mysql", url: connectionUri });
}, 180_000);

afterAll(async () => {
  await database?.stop?.();
  await container?.stop();
}, 60_000);

toolDispatchSqlAuthorityConformance("mysql", async (run) => {
  await run(database.sql);
});

registerDurableToolWorkerBackendChain("mysql", () => connectionUri, () => database.sql);
