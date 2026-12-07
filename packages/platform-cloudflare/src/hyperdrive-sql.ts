/**
 * Cloudflare Hyperdrive / Postgres / D1 SqlClient opener for the stateless Worker backend.
 *
 * Ensures Workers always open request-scoped `postgres` clients with transaction-pool-safe
 * defaults (`prepare: false`, `max: 5`, `fetchTypes: false`) and return an explicit `close()`
 * hook so callers can tear down sockets cleanly.
 */

import {
  SQL_CLIENT_BRAND,
  type SqlClient,
  type SqlRunResult,
  type SqlSelectResult,
  type SqlStatement,
} from "@open-managed-agents/sql-client";
import {
  createHyperdrivePostgresSqlClient,
  createPostgresSqlClient,
  type CreatePostgresSqlClientOptions,
  type HyperdriveBindingLike,
} from "@open-managed-agents/sql-client/adapters/postgres";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { resolveCfStatelessSqlDialect } from "./config";

export interface CfStatelessDatabaseEnv {
  readonly HYPERDRIVE?: HyperdriveBindingLike;
  readonly STATELESS_DATABASE_URL?: string;
  readonly MAIN_DB?: D1Database;
}

export interface OpenedCfStatelessSqlClient {
  readonly sql: SqlClient;
  readonly dialect: "postgres" | "sqlite";
  readonly source: "hyperdrive" | "postgres_url" | "fallback_sql" | "d1";
  close(): Promise<void>;
}

/**
 * Open a `SqlClient` and resolved dialect for the Cloudflare stateless session backend.
 * Priority: `env.HYPERDRIVE` -> `env.STATELESS_DATABASE_URL` -> explicit `fallbackSql` -> `env.MAIN_DB`.
 */
export async function openCfStatelessSqlClient(
  env: CfStatelessDatabaseEnv,
  fallbackSql?: SqlClient,
  postgresOptions: CreatePostgresSqlClientOptions = {},
): Promise<OpenedCfStatelessSqlClient> {
  if (env.HYPERDRIVE?.connectionString) {
    const client = await createHyperdrivePostgresSqlClient(env.HYPERDRIVE, postgresOptions);
    return {
      sql: client,
      dialect: "postgres",
      source: "hyperdrive",
      close: () => client.close(),
    };
  }
  const pgUrl = env.STATELESS_DATABASE_URL?.trim();
  if (pgUrl) {
    const client = await createPostgresSqlClient(pgUrl, {
      prepare: false,
      max: 5,
      fetchTypes: false,
      ...postgresOptions,
    });
    return {
      sql: client,
      dialect: "postgres",
      source: "postgres_url",
      close: () => client.close(),
    };
  }
  if (fallbackSql) {
    return {
      sql: fallbackSql,
      dialect: "sqlite",
      source: "fallback_sql",
      close: async () => undefined,
    };
  }
  if (env.MAIN_DB) {
    return {
      sql: new CfD1SqlClient(env.MAIN_DB),
      dialect: "sqlite",
      source: "d1",
      close: async () => undefined,
    };
  }
  throw new Error(
    "Cloudflare stateless session backend requires HYPERDRIVE, STATELESS_DATABASE_URL, MAIN_DB, or an explicit fallback SqlClient",
  );
}

interface LazyStatementRecord {
  sqlText: string;
  params: unknown[];
}

/**
 * Synchronously build a request-scoped `SqlClient` proxy for callers such as
 * synchronous composition factories (`managedSessionsCompositionFor`).
 *
 * - In `"sqlite"` mode when `fallbackSql` is given, returns `fallbackSql` directly (zero wrapper).
 * - In `"postgres"` mode, opens `openCfStatelessSqlClient` lazily on first query with
 *   `idleTimeoutSeconds: 5` and exposes `close()`.
 */
export function createLazyCfStatelessSqlClient(
  env: CfStatelessDatabaseEnv,
  fallbackSql?: SqlClient,
  postgresOptions: CreatePostgresSqlClientOptions = {},
): { sql: SqlClient; dialect: "postgres" | "sqlite"; close: () => Promise<void> } {
  const dialect = resolveCfStatelessSqlDialect(env);
  if (dialect === "sqlite" && fallbackSql) {
    return {
      sql: fallbackSql,
      dialect: "sqlite",
      close: async () => undefined,
    };
  }

  let openedPromise: Promise<OpenedCfStatelessSqlClient> | null = null;
  let closed = false;

  const ensureOpen = (): Promise<OpenedCfStatelessSqlClient> => {
    if (closed) {
      return Promise.reject(new Error("Lazy Cloudflare stateless SqlClient has been closed"));
    }
    if (!openedPromise) {
      openedPromise = openCfStatelessSqlClient(env, fallbackSql, {
        idleTimeoutSeconds: 5,
        ...postgresOptions,
      }).catch((error) => {
        openedPromise = null;
        throw error;
      });
    }
    return openedPromise;
  };

  const statementRecords = new WeakMap<SqlStatement, LazyStatementRecord>();

  const makeStatement = (sqlText: string, params: unknown[] = []): SqlStatement => {
    const stmt: SqlStatement = {
      bind: (...bound: unknown[]) => makeStatement(sqlText, bound),
      run: async <T = unknown>(): Promise<SqlRunResult<T>> => {
        const opened = await ensureOpen();
        return opened.sql.prepare(sqlText).bind(...params).run<T>();
      },
      first: async <T = unknown>(): Promise<T | null> => {
        const opened = await ensureOpen();
        return opened.sql.prepare(sqlText).bind(...params).first<T>();
      },
      all: async <T = unknown>(): Promise<SqlSelectResult<T>> => {
        const opened = await ensureOpen();
        return opened.sql.prepare(sqlText).bind(...params).all<T>();
      },
    };
    statementRecords.set(stmt, { sqlText, params });
    return stmt;
  };

  const sql: SqlClient = {
    [SQL_CLIENT_BRAND]: true,
    prepare: (sqlText: string) => makeStatement(sqlText),
    batch: async <T = unknown>(stmts: SqlStatement[]): Promise<Array<SqlRunResult<T>>> => {
      const opened = await ensureOpen();
      const bound = stmts.map((stmt) => {
        const rec = statementRecords.get(stmt);
        if (!rec) {
          throw new Error("LazyCfStatelessSqlClient.batch: foreign SqlStatement");
        }
        return opened.sql.prepare(rec.sqlText).bind(...rec.params);
      });
      return opened.sql.batch<T>(bound);
    },
    exec: async (sqlText: string): Promise<void> => {
      const opened = await ensureOpen();
      return opened.sql.exec(sqlText);
    },
    rowLockTransactions:
      dialect === "postgres"
        ? {
            capability: async (tables) => {
              const opened = await ensureOpen();
              if (!opened.sql.rowLockTransactions) {
                return {
                  supported: false,
                  engine: "postgres",
                  version: "unknown",
                  reason: "Underlying SqlClient does not expose rowLockTransactions",
                };
              }
              return opened.sql.rowLockTransactions.capability(tables);
            },
            run: async (body) => {
              const opened = await ensureOpen();
              if (!opened.sql.rowLockTransactions) {
                throw new Error("Underlying SqlClient does not expose rowLockTransactions");
              }
              return opened.sql.rowLockTransactions.run(body);
            },
          }
        : undefined,
  };

  return {
    sql,
    dialect,
    close: async () => {
      closed = true;
      const pending = openedPromise;
      openedPromise = null;
      if (!pending) return;
      const opened = await pending.catch(() => null);
      await opened?.close();
    },
  };
}
