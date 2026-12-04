import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll } from "vitest";
import { openNodeDatabase } from "../src/database";
import { sessionProjectionSqlAuthorityConformance } from "../../../packages/managed-agents-adapters-sql/test/session-projection-authority.shared";

let container: StartedPostgreSqlContainer | undefined;
let database: Awaited<ReturnType<typeof openNodeDatabase>>;

beforeAll(async () => {
  const configured = process.env.OMA_TEST_POSTGRES_URL;
  if (!configured) container = await new PostgreSqlContainer("postgres:16-alpine").start();
  const connectionUri = configured ?? container!.getConnectionUri();
  database = await openNodeDatabase({ kind: "postgres", url: connectionUri });
}, 180_000);

afterAll(async () => {
  await database?.stop?.();
  await container?.stop();
}, 60_000);

sessionProjectionSqlAuthorityConformance("postgres", async (run) => {
  await run(database.sql);
});
