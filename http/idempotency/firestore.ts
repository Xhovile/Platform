import { createHash } from "node:crypto";
import {
  IdempotencyKeyConflictError,
  IdempotencyLeaseLostError,
  type IdempotencyStore,
  type IdempotencyStoreBeginInput,
  type IdempotencyStoreBeginResult,
  type IdempotencyStoreCompleteInput,
  type IdempotencyStoreFailInput,
} from "./contracts.js";

type FirestoreSnapshotLike = {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
};

type FirestoreTransactionLike = {
  get(reference: unknown): Promise<FirestoreSnapshotLike>;
  set(reference: unknown, value: Record<string, unknown>): unknown;
  update(reference: unknown, value: Record<string, unknown>): unknown;
};

type FirestoreDatabaseLike = {
  collection(name: string): { doc(id: string): unknown };
  runTransaction<T>(callback: (transaction: FirestoreTransactionLike) => Promise<T>): Promise<T>;
};

type StoredIdempotencyRecord = {
  requestHash?: unknown;
  status?: unknown;
  leaseToken?: unknown;
  leaseExpiresAtMs?: unknown;
  expiresAtMs?: unknown;
  responseStatus?: unknown;
  responseBodyJson?: unknown;
};

function documentId(scope: string, userId: string, key: string): string {
  return createHash("sha256")
    .update(scope + "\u0000" + userId + "\u0000" + key)
    .digest("hex");
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCompleted(record: StoredIdempotencyRecord): boolean {
  return record.status === "completed";
}

/**
 * Firestore adapter. The SDK is injected structurally so Platform does not
 * require firebase-admin as a runtime dependency.
 *
 * Configure a Firestore TTL policy on the expiresAt field in the selected
 * collection to reclaim expired records automatically.
 */
export class FirestoreIdempotencyStore implements IdempotencyStore {
  private readonly database: FirestoreDatabaseLike;
  private readonly collectionName: string;

  constructor(database: unknown, options: { collectionName?: string } = {}) {
    this.database = database as FirestoreDatabaseLike;
    this.collectionName = options.collectionName ?? "idempotencyOperations";

    if (!this.collectionName.trim()) {
      throw new Error("Firestore idempotency collection name must not be empty.");
    }
  }

  async begin(input: IdempotencyStoreBeginInput): Promise<IdempotencyStoreBeginResult> {
    const id = documentId(input.scope, input.userId, input.key);
    const reference = this.database.collection(this.collectionName).doc(id);

    return this.database.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      const current = snapshot.exists
        ? snapshot.data() as StoredIdempotencyRecord
        : undefined;
      const currentExpiry = current?.expiresAtMs;

      if (current && isFiniteNumber(currentExpiry) && currentExpiry > input.nowMs) {
        if (current.requestHash !== input.requestHash) {
          throw new IdempotencyKeyConflictError();
        }

        if (isCompleted(current)) {
          return {
            kind: "replay",
            status: typeof current.responseStatus === "number" ? current.responseStatus : 200,
            bodyJson: typeof current.responseBodyJson === "string" ? current.responseBodyJson : "null",
          };
        }

        if (
          current.status === "processing" &&
          isFiniteNumber(current.leaseExpiresAtMs) &&
          current.leaseExpiresAtMs > input.nowMs
        ) {
          return {
            kind: "processing",
            retryAfterMs: Math.max(1, current.leaseExpiresAtMs - input.nowMs),
          };
        }
      }

      const expiresAtMs = input.nowMs + input.retentionMs;
      transaction.set(reference, {
        scope: input.scope,
        userId: input.userId,
        requestHash: input.requestHash,
        status: "processing",
        leaseToken: input.operationId,
        leaseExpiresAtMs: input.nowMs + input.leaseDurationMs,
        createdAtMs: input.nowMs,
        updatedAtMs: input.nowMs,
        expiresAtMs,
        expiresAt: new Date(expiresAtMs),
        responseStatus: null,
        responseBodyJson: null,
        completedAtMs: null,
      });

      return { kind: "started", id, leaseToken: input.operationId };
    });
  }

  async complete(input: IdempotencyStoreCompleteInput): Promise<boolean> {
    return this.database.runTransaction(async (transaction) => {
      const reference = this.database.collection(this.collectionName).doc(input.id);
      const snapshot = await transaction.get(reference);
      const current = snapshot.exists
        ? snapshot.data() as StoredIdempotencyRecord
        : undefined;

      if (
        !current ||
        current.status !== "processing" ||
        current.leaseToken !== input.leaseToken
      ) {
        return false;
      }

      transaction.update(reference, this.completionFields(input));
      return true;
    });
  }

  async completeInTransaction(
    rawTransaction: unknown,
    input: IdempotencyStoreCompleteInput,
  ): Promise<void> {
    const transaction = rawTransaction as FirestoreTransactionLike;
    const reference = this.database.collection(this.collectionName).doc(input.id);
    const snapshot = await transaction.get(reference);
    const current = snapshot.exists
      ? snapshot.data() as StoredIdempotencyRecord
      : undefined;

    if (
      !current ||
      current.status !== "processing" ||
      current.leaseToken !== input.leaseToken
    ) {
      throw new IdempotencyLeaseLostError();
    }

    transaction.update(reference, this.completionFields(input));
  }

  async fail(input: IdempotencyStoreFailInput): Promise<boolean> {
    return this.database.runTransaction(async (transaction) => {
      const reference = this.database.collection(this.collectionName).doc(input.id);
      const snapshot = await transaction.get(reference);
      const current = snapshot.exists
        ? snapshot.data() as StoredIdempotencyRecord
        : undefined;

      if (
        !current ||
        current.status !== "processing" ||
        current.leaseToken !== input.leaseToken
      ) {
        return false;
      }

      transaction.update(reference, {
        status: "failed",
        leaseExpiresAtMs: 0,
        failedAtMs: input.failedAtMs,
        updatedAtMs: input.failedAtMs,
      });
      return true;
    });
  }

  private completionFields(input: IdempotencyStoreCompleteInput): Record<string, unknown> {
    return {
      status: "completed",
      responseStatus: input.status,
      responseBodyJson: input.bodyJson,
      leaseExpiresAtMs: 0,
      completedAtMs: input.completedAtMs,
      updatedAtMs: input.completedAtMs,
      expiresAtMs: input.expiresAtMs,
      expiresAt: new Date(input.expiresAtMs),
    };
  }
}
