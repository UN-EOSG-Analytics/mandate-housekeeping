import { AsyncLocalStorage } from "node:async_hooks";
import { captureException } from "@sentry/nextjs";
import { Pool, type PoolConfig, type QueryConfig } from "pg";
import { getBudgetVersion, isReviewEnabled } from "./review-cycle";
import { KNOWN_BUDGET_VERSIONS, type BudgetVersion } from "./budget-version";
import {
  assertDatabaseIdentity,
  currentDeployment,
  DatabaseGuardError,
  type DatabaseIdentity,
} from "../deployment/environment";

const readOnlyContext = new AsyncLocalStorage<boolean>();

/**
 * Transaction and session control never goes through a transaction's query
 * function: a COMMIT, a SET ROLE or a SET SESSION CHARACTERISTICS would leave
 * the transaction the guard checked. The first keyword is read, past any
 * leading comments; nothing in src/ sends such a statement through `tx`.
 */
const TRANSACTION_CONTROL =
  /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(COMMIT|END|ROLLBACK|ABORT|BEGIN|START|SAVEPOINT|RELEASE|PREPARE|SET|RESET|DISCARD)\b/i;

/** Audit scripts can enforce explicit READ ONLY transactions across all services. */
export function withReadOnlyDatabase<T>(fn: () => T): T {
  return readOnlyContext.run(true, fn);
}

const globalForDb = global as unknown as {
  pool: Pool | undefined;
};

/**
 * Ensure sslmode=require is set when connecting via PgBouncer (port 6432).
 * Azure's built-in PgBouncer has a valid cert; rejectUnauthorized handles
 * verification on the Node side, so `require` is sufficient here.
 */
function getConnectionString(): string {
  const url = process.env.DATABASE_URL || "";
  if (!url)
    throw new Error(
      "DATABASE_URL is required; local database fallback is disabled",
    );
  if (url.includes("sslmode=")) return url;
  return url + (url.includes("?") ? "&" : "?") + "sslmode=require";
}

/**
 * Pool configuration for Vercel Serverless → Azure PgBouncer → Azure Postgres
 *
 * Topology:
 *   Vercel fn  →  PgBouncer :6432 (transaction pooling)  →  Postgres :5432
 *
 * Because PgBouncer multiplexes virtual connections to a small set of real
 * backend connections, each Vercel instance can hold more connections without
 * exhausting Postgres's limit. PgBouncer is the bottleneck, not Postgres.
 *
 * PgBouncer compatibility: the `pg` driver uses unnamed (Parse/Bind/Execute)
 * extended query protocol for parameterized queries — no named prepared
 * statements — so transaction pooling mode works without any extra flags.
 *
 * Settings:
 * - max: 10  — PgBouncer queues excess; safe across many concurrent fn instances
 * - idleTimeoutMillis: 10s — release quickly; serverless fns are short-lived
 * - connectionTimeoutMillis: 5s — fail fast if PgBouncer is overloaded
 * - allowExitOnIdle: true — clean Node exit between invocations
 */
// Which deployment this is, read at load: an undeclared or contradictory
// environment stops the module, and so the build and every request.
const deployment = currentDeployment();

const poolConfig: PoolConfig = {
  connectionString: getConnectionString(),
  max: 10,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000,
  allowExitOnIdle: true,
  ssl: {
    rejectUnauthorized: true,
  },
};

// Reuse pool across hot reloads in development
export const pool = globalForDb.pool || new Pool(poolConfig);

if (process.env.NODE_ENV !== "production") {
  globalForDb.pool = pool;
}

/**
 * Execute a SQL query with automatic connection management.
 * Connection is acquired from pool and released after query completes.
 */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[],
  version?: BudgetVersion,
): Promise<T[]> {
  return transaction((tx) => tx<T>(text, params), version);
}

/**
 * Query function type for use in transactions
 */
export type TransactionQueryFn = <R = Record<string, unknown>>(
  text: string,
  params?: unknown[],
) => Promise<R[]>;

/**
 * Execute a transaction with automatic rollback on error.
 * Useful for multi-statement operations that must be atomic.
 */
export async function transaction<T>(
  fn: (query: TransactionQueryFn) => Promise<T>,
  version?: BudgetVersion,
): Promise<T> {
  const selectedVersion = version ?? (await getBudgetVersion());
  if (!KNOWN_BUDGET_VERSIONS.includes(selectedVersion))
    throw new Error("Unknown budget version");
  const client = await pool.connect();
  try {
    await client.query(
      readOnlyContext.getStore() ? "BEGIN READ ONLY" : "BEGIN",
    );
    // SET LOCAL is transaction scoped: safe with PgBouncer and pooled connections.
    // RLS scopes every workflow table, including joins, aggregates and ID lookups.
    // The same statement asks the server which database and role this
    // transaction really has; the guard refuses before the caller's code runs.
    const identity = await client.query<DatabaseIdentity>(
      `SELECT set_config('app.budget_version', $1, true) AS budget_version,
              current_database() AS database_name,
              current_user AS role_name,
              session_user AS session_role_name,
              current_setting('transaction_read_only') AS read_only,
              current_setting('default_transaction_read_only') AS default_read_only`,
      [selectedVersion],
    );
    assertDatabaseIdentity(deployment, identity.rows[0], {
      readOnlyContext: readOnlyContext.getStore() === true,
    });
    const txQuery: TransactionQueryFn = async (text, params) => {
      const control = TRANSACTION_CONTROL.exec(text);
      if (control) {
        throw new DatabaseGuardError(
          `Database guard: ${control[1].toUpperCase()} is transaction or session control and is not sent inside a checked transaction. Nothing was run.`,
        );
      }
      if (
        !isReviewEnabled(selectedVersion) &&
        /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+mandates_housekeeping\.(?:mandate_decisions|mandate_comments|entity_review_mode|review_change_responses|docx_uploads)\b/i.test(
          text,
        )
      ) {
        throw new Error("Review is disabled for this budget cycle");
      }
      // The extended protocol takes exactly one statement per call, so a text
      // such as "COMMIT; INSERT ..." is refused by the server instead of
      // ending the checked transaction and running on.
      const config: QueryConfig & { queryMode: "extended" } = {
        text,
        values: params ?? [],
        queryMode: "extended",
      };
      const result = await client.query(config);
      return result.rows;
    };
    const result = await fn(txQuery);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof DatabaseGuardError) {
      // Some callers catch every error (the sign-in action does), so report a
      // refusal here, where it happens.
      console.error(error.message);
      captureException(error);
    }
    throw error;
  } finally {
    client.release();
  }
}

