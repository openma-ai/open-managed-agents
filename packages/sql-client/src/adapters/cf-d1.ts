// Cloudflare D1 implementation of SqlClient.
//
// Direct passthrough — the SqlClient surface deliberately mirrors D1's
// binding API, so each method delegates verbatim to the underlying
// D1Database / D1PreparedStatement.

import { driverRetry } from "../db-errors";
import {
  isSqlClient,
  SQL_CLIENT_BRAND,
  type SqlClient,
  type SqlRunResult,
  type SqlSelectResult,
  type SqlStatement,
} from "../ports";
import { translateCfD1Error } from "./cf-d1-errors";

const retryD1 = driverRetry(translateCfD1Error);

class CfD1SqlStatement implements SqlStatement {
  constructor(private stmt: D1PreparedStatement) {}

  bind(...params: unknown[]): SqlStatement {
    return new CfD1SqlStatement(this.stmt.bind(...(params as never[])));
  }

  async run<T = unknown>(): Promise<SqlRunResult<T>> {
    return retryD1(async () => {
      const r = await this.stmt.run<T>();
      return {
        results: r.results as T[] | undefined,
        meta: { changes: r.meta?.changes ?? 0, last_row_id: r.meta?.last_row_id },
        success: r.success,
      };
    });
  }

  async first<T = unknown>(): Promise<T | null> {
    return retryD1(async () => {
      const r = await this.stmt.first<T>();
      return r ?? null;
    });
  }

  async all<T = unknown>(): Promise<SqlSelectResult<T>> {
    return retryD1(async () => {
      const r = await this.stmt.all<T>();
      return {
        results: r.results as T[] | undefined,
        meta: { changes: r.meta?.changes ?? 0, last_row_id: r.meta?.last_row_id },
      };
    });
  }

  /** Internal — used by CfD1SqlClient.batch to access the underlying D1 stmt. */
  unwrap(): D1PreparedStatement {
    return this.stmt;
  }
}

export class CfD1SqlClient implements SqlClient {
  readonly [SQL_CLIENT_BRAND] = true as const;
  constructor(private readonly db: D1Database) {}

  prepare(sql: string): SqlStatement {
    return new CfD1SqlStatement(this.db.prepare(sql));
  }

  async batch<T = unknown>(stmts: SqlStatement[]): Promise<Array<SqlRunResult<T>>> {
    return retryD1(async () => {
      const d1Stmts = stmts.map((s) => {
        // The batch contract: all statements MUST come from this client's
        // prepare(). Mixing adapters in one batch is undefined.
        if (!(s instanceof CfD1SqlStatement)) {
          throw new Error("CfD1SqlClient.batch: foreign SqlStatement (not from this client's prepare)");
        }
        return s.unwrap();
      });
      const results = await this.db.batch<T>(d1Stmts);
      return results.map((r) => ({
        results: r.results as T[] | undefined,
        meta: { changes: r.meta?.changes ?? 0, last_row_id: r.meta?.last_row_id },
        success: r.success,
      }));
    });
  }

  async exec(sql: string): Promise<void> {
    // D1's `exec()` parser treats newlines inside a CREATE statement as a
    // statement boundary in workerd (and returns SQLITE_ERROR: incomplete
    // input).  All callers already use this method for migration/DDL SQL, so
    // execute each complete statement through the prepared-statement path.
    // Keep quoted semicolons intact; this is intentionally a tiny migration
    // splitter rather than a general SQL parser.
    const statements = sql
      .split(/;(?=(?:[^']|'[^']*')*$)/u)
      .map((statement) => statement.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await this.prepare(statement).run();
    }
  }
}

const d1ClientCache = new WeakMap<D1Database, CfD1SqlClient>();

/** Convenience: wrap a D1Database binding as a SqlClient (pass-through if already a SqlClient). */
export function sqlClientFromD1(db: D1Database | SqlClient): SqlClient {
  if (isSqlClient(db)) return db;
  let cached = d1ClientCache.get(db);
  if (!cached) {
    cached = new CfD1SqlClient(db);
    d1ClientCache.set(db, cached);
  }
  return cached;
}
