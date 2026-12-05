export type IdempotencyStoreBeginInput = {
  /** Unique token for this attempt. A new token is generated when an expired lease is reclaimed. */
  operationId: string;
  /** Application- and operation-specific namespace. */
  scope: string;
  /** Authenticated principal identifier. */
  userId: string;
  /** Opaque client-supplied idempotency key. */
  key: string;
  /** SHA-256 fingerprint of the canonical request. */
  requestHash: string;
  nowMs: number;
  leaseDurationMs: number;
  retentionMs: number;
};

export type IdempotencyStoreBeginResult =
  | { kind: "started"; id: string; leaseToken: string }
  | { kind: "processing"; retryAfterMs: number }
  | { kind: "replay"; status: number; bodyJson: string };

export type IdempotencyStoreCompleteInput = {
  id: string;
  leaseToken: string;
  status: number;
  bodyJson: string;
  completedAtMs: number;
  expiresAtMs: number;
};

export type IdempotencyStoreFailInput = {
  id: string;
  leaseToken: string;
  failedAtMs: number;
};

export interface IdempotencyStore {
  /**
   * Atomically create or claim an operation. Implementations must serialize
   * competing claims for the same (scope, userId, key) tuple.
   */
  begin(input: IdempotencyStoreBeginInput): Promise<IdempotencyStoreBeginResult>;

  /** Complete an operation only when the supplied lease token still owns it. */
  complete(input: IdempotencyStoreCompleteInput): Promise<boolean>;

  /** Release a failed operation only when the supplied lease token still owns it. */
  fail(input: IdempotencyStoreFailInput): Promise<boolean>;

  /**
   * Optional transaction-aware completion hook. Firestore consumers use this
   * to commit the idempotency response with the business mutation atomically.
   */
  completeInTransaction?(
    transaction: unknown,
    input: IdempotencyStoreCompleteInput,
  ): Promise<void> | void;
}

export class IdempotencyKeyConflictError extends Error {
  constructor() {
    super("This Idempotency-Key was already used for a different request.");
    this.name = "IdempotencyKeyConflictError";
  }
}

export class IdempotencyLeaseLostError extends Error {
  constructor() {
    super("The idempotency processing lease is no longer owned by this operation.");
    this.name = "IdempotencyLeaseLostError";
  }
}
