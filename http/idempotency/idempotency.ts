import { createHash, randomUUID } from "node:crypto";
import type {
  IdempotencyStore,
  IdempotencyStoreCompleteInput,
  IdempotencyStoreFailInput,
} from "./contracts.js";

export type IdempotencyBeginResult =
  | { kind: "started"; id: string; leaseToken: string }
  | { kind: "replay"; status: number; body: unknown }
  | { kind: "processing"; retryAfterMs: number };

export type BeginIdempotentOperationInput = {
  store: IdempotencyStore;
  scope: string;
  key: string;
  userId: string;
  requestHash: string;
  now?: () => number;
  leaseDurationMs?: number;
  retentionMs?: number;
};

export type CompleteIdempotentOperationInput = {
  store: IdempotencyStore;
  id: string;
  leaseToken: string;
  status: number;
  body: unknown;
  transaction?: unknown;
  now?: () => number;
  retentionMs?: number;
};

export type FailIdempotentOperationInput = {
  store: IdempotencyStore;
  id: string;
  leaseToken: string;
  now?: () => number;
};

export const DEFAULT_IDEMPOTENCY_LEASE_MS = 60_000;
export const DEFAULT_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1_000;

function stableJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    return value.map((entry) => entry === undefined ? null : stableJsonValue(entry));
  }

  const candidate = value as { toJSON?: () => unknown };
  if (typeof candidate.toJSON === "function") {
    return stableJsonValue(candidate.toJSON());
  }

  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) result[key] = stableJsonValue(entry);
  }
  return result;
}

/**
 * Hash a request payload with deterministic object-key ordering. Callers should
 * include the HTTP method and canonical route in the value being fingerprinted.
 */
export function hashIdempotencyRequest(value: unknown): string {
  const serialized = typeof value === "string"
    ? value
    : JSON.stringify(stableJsonValue(value));

  if (typeof serialized !== "string") {
    throw new TypeError("The idempotency request cannot be serialized as JSON.");
  }

  return createHash("sha256").update(serialized).digest("hex");
}

function parseStoredBody(bodyJson: string): unknown {
  try {
    return JSON.parse(bodyJson) as unknown;
  } catch {
    return bodyJson;
  }
}

function positiveDuration(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(name + " must be a positive safe integer.");
  }
  return value;
}

function requiredText(value: string, name: string, maxLength?: number): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(name + " is required.");
  if (maxLength !== undefined && normalized.length > maxLength) {
    throw new Error(name + " exceeds the maximum length of " + maxLength + ".");
  }
  return normalized;
}

export async function beginIdempotentOperation(
  input: BeginIdempotentOperationInput,
): Promise<IdempotencyBeginResult> {
  const scope = requiredText(input.scope, "scope", 200);
  const key = requiredText(input.key, "key", 200);
  const userId = requiredText(input.userId, "userId", 256);
  const requestHash = requiredText(input.requestHash, "requestHash", 256);
  const leaseDurationMs = positiveDuration(
    input.leaseDurationMs ?? DEFAULT_IDEMPOTENCY_LEASE_MS,
    "leaseDurationMs",
  );
  const retentionMs = positiveDuration(
    input.retentionMs ?? DEFAULT_IDEMPOTENCY_RETENTION_MS,
    "retentionMs",
  );
  const nowMs = (input.now ?? Date.now)();

  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new Error("The idempotency clock must return a non-negative safe integer.");
  }

  const result = await input.store.begin({
    operationId: randomUUID(),
    scope,
    key,
    userId,
    requestHash,
    nowMs,
    leaseDurationMs,
    retentionMs,
  });

  if (result.kind === "replay") {
    return {
      kind: "replay",
      status: result.status,
      body: parseStoredBody(result.bodyJson),
    };
  }

  return result;
}

function serializeResponseBody(body: unknown): string {
  const serialized = JSON.stringify(body === undefined ? null : body);
  if (typeof serialized !== "string") {
    throw new TypeError("The idempotency response cannot be serialized as JSON.");
  }
  return serialized;
}

export async function completeIdempotentOperation(
  input: CompleteIdempotentOperationInput,
): Promise<boolean | void> {
  if (!Number.isSafeInteger(input.status) || input.status < 100 || input.status > 599) {
    throw new Error("The idempotency response status must be an HTTP status code.");
  }

  const nowMs = (input.now ?? Date.now)();
  const retentionMs = positiveDuration(
    input.retentionMs ?? DEFAULT_IDEMPOTENCY_RETENTION_MS,
    "retentionMs",
  );

  const completion: IdempotencyStoreCompleteInput = {
    id: requiredText(input.id, "id"),
    leaseToken: requiredText(input.leaseToken, "leaseToken"),
    status: input.status,
    bodyJson: serializeResponseBody(input.body),
    completedAtMs: nowMs,
    expiresAtMs: nowMs + retentionMs,
  };

  if (input.transaction !== undefined) {
    if (!input.store.completeInTransaction) {
      throw new Error("This idempotency store does not support transaction-aware completion.");
    }
    await input.store.completeInTransaction(input.transaction, completion);
    return;
  }

  return input.store.complete(completion);
}

export async function failIdempotentOperation(
  input: FailIdempotentOperationInput,
): Promise<boolean> {
  const failure: IdempotencyStoreFailInput = {
    id: requiredText(input.id, "id"),
    leaseToken: requiredText(input.leaseToken, "leaseToken"),
    failedAtMs: (input.now ?? Date.now)(),
  };

  return input.store.fail(failure);
}
