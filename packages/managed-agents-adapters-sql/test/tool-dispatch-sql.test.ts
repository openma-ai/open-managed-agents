import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import { managedToolRequestSchema } from "../src";
import { toolDispatchSqlAuthorityConformance } from "./tool-dispatch-authority.shared";

toolDispatchSqlAuthorityConformance("sqlite", async (run) => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await sql.exec(managedToolRequestSchema);
  await run(sql);
});
