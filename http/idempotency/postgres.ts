import { IdempotencyKeyConflictError } from "./contracts.js";
import type {
  IdempotencyStore,
  IdempotencyStoreBeginInput,
  IdempotencyStoreBeginResult,
  IdempotencyStoreCompleteInput,
  IdempotencyStoreFailInput,
} from "./contracts.js";

export type PostgresQueryResult<Row extends Record<string, unknown> = Record<string, unknown>> = {
  rows: Row[];
  rowCount?: number | null;
};

export interface PostgresClientLike {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<PostgresQueryResult<Row>>;
  release(): void;
}

export interface PostgresPoolLike {
  connect(): Promise<PostgresClientLike>;
}

/**
 * Apply this schema through the application's normal migration process.
 * Platform deliberately does not create or mutate schemas during requests.
 */
export const POSTGRES_IDEMPOTENCY_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS platform_idempotency_operations (",
  "  id TEXT PRIMARY KEY,",
  "  scope TEXT NOT NULL,",
  "  user_id TEXT NOT NULL,",
  "  idempotency_key TEXT NOT NULL,",
  "  request_hash TEXT NOT NULL,",
  "  status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),",
  "  lease_token TEXT NOT NULL,",
  "  lease_expires_at_ms BIGINT NOT NULL,",
  "  expires_at_ms BIGINT NOT NULL,",
  "  response_status INTEGER,",
  "  response_body_json TEXT,",
  "  created_at_ms BIGINT NOT NULL,",
  "  updated_at_ms BIGINT NOT NULL,",
  "  completed_at_ms BIGINT",
  ");",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_idempotency_operations_identity",
  "  ON platform_idempotency_operations (scope, user_id, idempotency_key);",
  "CREATE INDEX IF NOT EXISTS idx_platform_idempotency_operations_expiry",
  "  ON platform_idempotency_operations (expires_at_ms);",
].join("\n");

type IdempotencyRow = Record<string, unknown> & {
  id: string;
  request_hash: string;
  status: string;
  lease_token: string;
  lease_expires_at_ms: string | number;
  expires_at_ms: string | number;
  response_status?: number | null;
  response_body_json?: string | null;
};

function asNumber(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function hasRows(result: PostgresQueryResult): boolean {
  return result.rows.length > 0 || result.rowCount === 1;
}

/** PostgreSQL adapter using an injected pg-compatible pool. */
export class PostgresIdempotencyStore implements IdempotencyStore {
  constructor(private readonly pool: PostgresPoolLike) {}

  async begin(input: IdempotencyStoreBeginInput): Promise<IdempotencyStoreBeginResult> {
    const client = await this.pool.connect();
    let inTransaction = false;

    try {
      await client.query("BEGIN");
      inTransaction = true;

      const inserted = await client.query(
        [
          "INSERT INTO platform_idempotency_operations (",
          "id, scope, user_id, idempotency_key, request_hash, status, lease_token,",
          "lease_expires_at_ms, expires_at_ms, created_at_ms, updated_at_ms",
          ") VALUES ($1, $2, $3, $4, $5, 'processing', $6, $7, $8, $9, $9)",
          "ON CONFLICT (scope, user_id, idempotency_key) DO NOTHING",
          "RETURNING id",
        ].join(" "),
        [
          input.operationId,
          input.scope,
          input.userId,
          input.key,
          input.requestHash,
          input.operationId,
          input.nowMs + input.leaseDurationMs,
          input.nowMs + input.retentionMs,
          input.nowMs,
        ],
      );

      if (hasRows(inserted)) {
        await client.query("COMMIT");
        inTransaction = false;
        return {
          kind: "started",
          id: input.operationId,
          leaseToken: input.operationId,
        };
      }

      const selected = await client.query<IdempotencyRow>(
        [
          "SELECT id, request_hash, status, lease_token, lease_expires_at_ms,",
          "expires_at_ms, response_status, response_body_json",
          "FROM platform_idempotency_operations",
          "WHERE scope = $1 AND user_id = $2 AND idempotency_key = $3",
          "FOR UPDATE",
        ].join(" "),
        [input.scope, input.userId, input.key],
      );

      const existing = selected.rows[0];
      if (!existing) {
        throw new Error("The idempotency record disappeared while it was being claimed.");
      }

      const expiresAtMs = asNumber(existing.expires_at_ms);
      if (expiresAtMs > input.nowMs && existing.request_hash !== input.requestHash) {
        throw new IdempotencyKeyConflictError();
      }

      if (expiresAtMs > input.nowMs && existing.status === "completed") {
        await client.query("COMMIT");
        inTransaction = false;
        return {
          kind: "replay",
          status: typeof existing.response_status === "number" ? existing.response_status : 200,
          bodyJson: typeof existing.response_body_json === "string"
            ? existing.response_body_json
            : "null",
        };
      }

      const leaseExpiresAtMs = asNumber(existing.lease_expires_at_ms);
      if (
        expiresAtMs > input.nowMs &&
        existing.status === "processing" &&
        leaseExpiresAtMs > input.nowMs
      ) {
        await client.query("COMMIT");
        inTransaction = false;
        return {
          kind: "processing",
          retryAfterMs: Math.max(1, leaseExpiresAtMs - input.nowMs),
        };
      }

      await client.query(
        [
          "UPDATE platform_idempotency_operations",
          "SET request_hash = $1, status = 'processing', lease_token = $2,",
          "lease_expires_at_ms = $3, expires_at_ms = $4, response_status = NULL,",
          "response_body_json = NULL, completed_at_ms = NULL, updated_at_ms = $5",
          "WHERE id = $6",
        ].join(" "),
        [
          input.requestHash,
          input.operationId,
          input.nowMs + input.leaseDurationMs,
          input.nowMs + input.retentionMs,
          input.nowMs,
          existing.id,
        ],
      );

      await client.query("COMMIT");
      inTransaction = false;
      return {
        kind: "started",
        id: existing.id,
        leaseToken: input.operationId,
      };
    } catch (error) {
      if (inTransaction) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve the original error.
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async complete(input: IdempotencyStoreCompleteInput): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        [
          "UPDATE platform_idempotency_operations",
          "SET status = 'completed', response_status = $1, response_body_json = $2,",
          "lease_expires_at_ms = 0, completed_at_ms = $3, updated_at_ms = $3, expires_at_ms = $4",
          "WHERE id = $5 AND lease_token = $6 AND status = 'processing'",
          "RETURNING id",
        ].join(" "),
        [
          input.status,
          input.bodyJson,
          input.completedAtMs,
          input.expiresAtMs,
          input.id,
          input.leaseToken,
        ],
      );
      return hasRows(result);
    } finally {
      client.release();
    }
  }

  async fail(input: IdempotencyStoreFailInput): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        [
          "UPDATE platform_idempotency_operations",
          "SET status = 'failed', lease_expires_at_ms = 0, updated_at_ms = $1",
          "WHERE id = $2 AND lease_token = $3 AND status = 'processing'",
          "RETURNING id",
        ].join(" "),
        [input.failedAtMs, input.id, input.leaseToken],
      );
      return hasRows(result);
    } finally {
      client.release();
    }
  }
}
