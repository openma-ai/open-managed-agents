import { resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { migrateNodeMysqlSchema } from "@open-managed-agents/db-schema/node-mysql";
import type {
  SqlClient,
  SqlExecMeta,
  SqlRunResult,
  SqlSelectResult,
  SqlStatement,
} from "@open-managed-agents/sql-client";

const previousSnapshot = "f1e9f474-d719-4e31-b69e-dd7ae24f9bd4";
const invitationsSnapshot = "725618e8-372f-4f13-98a7-44a94146b663";
const heldAfterExhaustedSnapshot = "173fcc90-140f-4d11-92d5-9c8d917213e9";
const runtimeResourceTablesSnapshot = "a569ec0b-0d55-4c2a-bd30-401b50191e4b";
const sandboxTokenHashesSnapshot = "b328314c-2463-496b-9428-8396e54e5a8c";
const previousWorkSnapshot = "6f23cfa4-a1c3-4c7a-8efa-040a495a1191";
const toolRequestsSnapshot = "ea72d2bf-9ff1-4794-a1b2-b9d90ea80927";
const toolRequestMetadataSnapshot = "e60ec3de-eccb-4c9f-8347-e3e4a2788de8";
const projectionSnapshot = "b527eb1c-e87e-4392-9fa2-8b2843424ec3";
const ephemeralDeltaAndWakeupSnapshot = "f43950cb-e8af-4a06-ba08-b9cf30bad0d9";
const workTokenHashSnapshot = "300395d6-a7de-4f10-86c8-8f3a56176383";
const currentSnapshot = "b854384f-001f-4d5e-b840-584a73d60fbf";
const migrations = resolve(import.meta.dirname, "../migrations-sqlite");

describe("main-node MySQL snapshot migrations", () => {
  it.each([
    { name: "a fresh migration", initialIndex: [] },
    {
      name: "a restart after index creation",
      initialIndex: ["tenant_id", "created_at", "id"],
    },
  ])("promotes the usage attribution snapshot after $name", async ({ initialIndex }) => {
    const sql = new MigrationSqlClient(previousSnapshot, initialIndex);

    await migrateNodeMysqlSchema(sql, migrations);

    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.indexColumns).toEqual(["tenant_id", "created_at", "id"]);
    expect(sql.createdAttributionIndex).toBe(initialIndex.length === 0);
    expect(sql.createdTables).not.toContain("managed_custom_invocations");
  });

  it("upgrades the previous member schema to invitations", async () => {
    const sql = new MigrationSqlClient("2f8c3bdc-8be5-4f77-bc24-0d50f5ec66b3", ["tenant_id", "created_at", "id"]);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
  });

  it("upgrades an installed schema to the runtime resource tables", async () => {
    const sql = new MigrationSqlClient(heldAfterExhaustedSnapshot, ["tenant_id", "created_at", "id"]);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.createdTables).toEqual(expect.arrayContaining(["runtime_resource_orphans"]));
    expect(sql.createdTables).not.toContain("runtime_resource_fences");
  });

  it("adds the sandbox token hashes column to the runtime resource tables snapshot (#561)", async () => {
    const sql = new MigrationSqlClient(runtimeResourceTablesSnapshot, ["tenant_id", "created_at", "id"]);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.statements.some((statement) => /sandbox_token_hashes/u.test(statement))).toBe(true);
  });

  it("copies the Work-claim restore pointer before dropping the retired fence table", async () => {
    const sql = new MigrationSqlClient(sandboxTokenHashesSnapshot, ["tenant_id", "created_at", "id"]);
    sql.legacyTables.set("runtime_resource_fences", 1);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_environment_work` ADD COLUMN `runtime_publication_json` TEXT/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_environment_work` ADD COLUMN `sandbox_token_hashes` TEXT/u.test(statement))).toBe(true);
    const copy = sql.statements.findIndex((statement) => /UPDATE managed_environment_work/u.test(statement));
    const drop = sql.statements.findIndex((statement) => /DROP TABLE IF EXISTS .*runtime_resource_fences/u.test(statement));
    expect(copy).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(copy);
  });

  it("retains the retired fence table when DROP is denied (least-privilege user)", async () => {
    const sql = new MigrationSqlClient(sandboxTokenHashesSnapshot, ["tenant_id", "created_at", "id"]);
    sql.legacyTables.set("runtime_resource_fences", 1);
    sql.dropDenyError = Object.assign(new Error("DROP command denied to user"), {
      code: "ER_TABLEACCESS_DENIED_ERROR",
      errno: 1142,
    });

    await migrateNodeMysqlSchema(sql, migrations);

    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.statements.some((statement) => /UPDATE managed_environment_work/u.test(statement))).toBe(true);
    expect(sql.legacyTables.has("runtime_resource_fences")).toBe(true);
  });

  it("rethrows unexpected errors when dropping the retired fence table", async () => {
    const sql = new MigrationSqlClient(sandboxTokenHashesSnapshot, ["tenant_id", "created_at", "id"]);
    sql.legacyTables.set("runtime_resource_fences", 1);
    sql.dropDenyError = new Error("connection lost during drop");

    await expect(migrateNodeMysqlSchema(sql, migrations)).rejects.toThrow("connection lost during drop");
    expect(sql.snapshotId).toBe(sandboxTokenHashesSnapshot);
  });

  it("adds published_at_ms, sandbox_token_hashes, publish index, and lock table when upgrading from 0036 (#615)", async () => {
    const sql = new MigrationSqlClient(toolRequestsSnapshot, []);
    sql.legacyTables.set("managed_tool_requests", 0);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_tool_requests` ADD COLUMN `published_at_ms` BIGINT/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_tool_requests` ADD COLUMN `sandbox_token_hashes` TEXT/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /CREATE INDEX `managed_tool_requests_publish_idx` ON `managed_tool_requests`/u.test(statement))).toBe(true);
    expect(sql.createdTables).toContain("managed_tool_request_locks");
  });

  it("adds event_seq and rebuildable projection tables when upgrading from 0037 (ADR 0018)", async () => {
    const sql = new MigrationSqlClient(toolRequestMetadataSnapshot, []);
    sql.legacyTables.set("managed_session_events", 0);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_session_events` ADD COLUMN `event_seq` BIGINT/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /CREATE INDEX `idx_managed_session_events_workspace_session_seq` ON `managed_session_events`/u.test(statement))).toBe(true);
    expect(sql.createdTables).toContain("session_thread_projection");
    expect(sql.createdTables).toContain("session_open_calls");
  });

  it("adds session_ephemeral_deltas and session_scheduled_wakeups when upgrading from 0038", async () => {
    const sql = new MigrationSqlClient(projectionSnapshot, []);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.createdTables).toContain("session_ephemeral_deltas");
    expect(sql.createdTables).toContain("session_scheduled_wakeups");
  });

  it("adds work_token_hash, work_token_expires_at, and index when upgrading from 0039 (#561)", async () => {
    const sql = new MigrationSqlClient(ephemeralDeltaAndWakeupSnapshot, []);
    sql.legacyTables.set("managed_environment_work", 0);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_environment_work` ADD COLUMN `work_token_hash` VARCHAR\(191\)/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_environment_work` ADD COLUMN `work_token_expires_at` BIGINT/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /CREATE INDEX `idx_managed_environment_work_token_hash` ON `managed_environment_work`/u.test(statement))).toBe(true);
  });

  it("adds sealed_egress_ca on all three attempt tables when upgrading from 0040 (#590)", async () => {
    const sql = new MigrationSqlClient(workTokenHashSnapshot, []);
    sql.legacyTables.set("managed_environment_work", 0);
    sql.legacyTables.set("managed_session_executions", 0);
    sql.legacyTables.set("managed_tool_requests", 0);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_environment_work` ADD COLUMN `sealed_egress_ca` TEXT/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_session_executions` ADD COLUMN `sealed_egress_ca` TEXT/u.test(statement))).toBe(true);
    expect(sql.statements.some((statement) =>
      /ALTER TABLE `managed_tool_requests` ADD COLUMN `sealed_egress_ca` TEXT/u.test(statement))).toBe(true);
  });

  it.each([invitationsSnapshot, previousWorkSnapshot, currentSnapshot])(
    "starts from snapshot %s without DROP permission and retains empty legacy tables",
    async (snapshot) => {
      const sql = new MigrationSqlClient(snapshot, ["tenant_id", "created_at", "id"]);
      sql.legacyTables.set("agents", 0).set("agent_versions", 0);

      await migrateNodeMysqlSchema(sql, migrations);
      await migrateNodeMysqlSchema(sql, migrations);

      expect([...sql.legacyTables]).toEqual([["agents", 0], ["agent_versions", 0]]);
      expect(sql.snapshotId).toBe(currentSnapshot);
    },
  );

  it("restarts an already upgraded snapshot whose legacy tables were previously dropped", async () => {
    const sql = new MigrationSqlClient(currentSnapshot, ["tenant_id", "created_at", "id"]);
    await migrateNodeMysqlSchema(sql, migrations);
    expect(sql.snapshotId).toBe(currentSnapshot);
  });

  it.each(["agents", "agent_versions"])("refuses to retire %s before its rows are moved", async (table) => {
    const sql = new MigrationSqlClient(invitationsSnapshot, ["tenant_id", "created_at", "id"]);
    sql.legacyTables.set("agents", 0).set("agent_versions", 0).set(table, 2);
    await expect(migrateNodeMysqlSchema(sql, migrations)).rejects.toThrow(`${table} still has 2 row(s)`);
    expect(sql.legacyTables.get(table)).toBe(2);
    expect(sql.snapshotId).toBe(invitationsSnapshot);
  });

  it("fails closed when an existing attribution index has the wrong shape", async () => {
    const sql = new MigrationSqlClient(previousSnapshot, ["tenant_id", "id"]);

    await expect(migrateNodeMysqlSchema(sql, migrations)).rejects.toThrow(
      "idx_usage_events_attribution has unexpected columns: tenant_id, id",
    );
    expect(sql.snapshotId).toBe(previousSnapshot);
  });
});

class MigrationSqlClient implements SqlClient {
  createdAttributionIndex = false;
  dropDenyError: Error | null = null;
  readonly createdTables: string[] = [];
  readonly legacyTables = new Map<string, number>();
  readonly statements: string[] = [];

  constructor(
    public snapshotId: string,
    public indexColumns: string[],
  ) {}

  prepare(sql: string): SqlStatement {
    this.statements.push(sql);
    return new MigrationStatement(this, sql);
  }

  async batch<T = unknown>(_stmts: SqlStatement[]): Promise<Array<SqlRunResult<T>>> {
    return [];
  }

  async exec(sql: string): Promise<void> {
    this.statements.push(sql);
    if (/\bDROP\s+TABLE\b/i.test(sql)) {
      if (sql.includes("runtime_resource_fences")) {
        if (this.dropDenyError) throw this.dropDenyError;
        this.legacyTables.delete("runtime_resource_fences");
      } else {
        throw new Error("DROP command denied to migration user");
      }
    }
    const created = /CREATE TABLE IF NOT EXISTS `([a-z_]+)`/.exec(sql);
    if (created) this.createdTables.push(created[1]!);
    if (sql.includes("CREATE INDEX `idx_usage_events_attribution`")) {
      this.createdAttributionIndex = true;
      this.indexColumns = ["tenant_id", "created_at", "id"];
    }
  }
}

class MigrationStatement implements SqlStatement {
  private params: unknown[] = [];

  constructor(
    private readonly client: MigrationSqlClient,
    private readonly sql: string,
  ) {}

  bind(...params: unknown[]): SqlStatement {
    this.params = params;
    return this;
  }

  async run<T = unknown>(): Promise<SqlRunResult<T>> {
    if (this.sql.includes("UPDATE openma_schema_metadata")) {
      const [nextSnapshot, , , expectedSnapshot] = this.params as [string, number, string, string];
      if (this.client.snapshotId === expectedSnapshot) this.client.snapshotId = nextSnapshot;
    } else if (this.sql.includes("INSERT INTO openma_schema_metadata")) {
      this.client.snapshotId = this.params[1] as string;
    }
    return { meta: changed(1) };
  }

  async first<T = unknown>(): Promise<T | null> {
    if (this.sql.includes("GET_LOCK")) return { acquired: 1 } as T;
    if (this.sql.includes("RELEASE_LOCK")) return { released: 1 } as T;
    if (this.sql.includes("SELECT snapshot_id FROM openma_schema_metadata")) {
      return { snapshot_id: this.client.snapshotId } as T;
    }
    if (this.sql.includes("information_schema.tables")) {
      return this.client.legacyTables.has(this.params[0] as string) ? { present: 1 } as T : null;
    }
    const count = /^SELECT COUNT\(\*\) AS n FROM `([a-z_]+)`$/.exec(this.sql);
    if (count) return { n: this.client.legacyTables.get(count[1]!) ?? 0 } as T;
    return null;
  }

  async all<T = unknown>(): Promise<SqlSelectResult<T>> {
    if (this.sql.includes("information_schema.statistics")) {
      return {
        results: this.client.indexColumns.map((name, index) => ({
          name,
          position: index + 1,
        })) as T[],
        meta: changed(0),
      };
    }
    return { results: [], meta: changed(0) };
  }
}

function changed(changes: number): SqlExecMeta {
  return { changes };
}
