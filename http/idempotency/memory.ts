import {
  IdempotencyKeyConflictError,
  type IdempotencyStore,
  type IdempotencyStoreBeginInput,
  type IdempotencyStoreBeginResult,
  type IdempotencyStoreCompleteInput,
  type IdempotencyStoreFailInput,
} from "./contracts.js";

/** Process-local adapter intended for tests and single-process development only. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, {
    requestHash: string;
    state: "processing" | "completed" | "failed";
    leaseToken: string;
    leaseExpiresAtMs: number;
    expiresAtMs: number;
    responseStatus?: number;
    responseBodyJson?: string;
  }>();

  async begin(input: IdempotencyStoreBeginInput): Promise<IdempotencyStoreBeginResult> {
    const key = JSON.stringify([input.scope, input.userId, input.key]);
    const existing = this.records.get(key);

    if (existing && existing.expiresAtMs > input.nowMs) {
      if (existing.requestHash !== input.requestHash) {
        throw new IdempotencyKeyConflictError();
      }

      if (existing.state === "completed") {
        return {
          kind: "replay",
          status: existing.responseStatus ?? 200,
          bodyJson: existing.responseBodyJson ?? "null",
        };
      }

      if (existing.state === "processing" && existing.leaseExpiresAtMs > input.nowMs) {
        return {
          kind: "processing",
          retryAfterMs: Math.max(1, existing.leaseExpiresAtMs - input.nowMs),
        };
      }
    }

    this.records.set(key, {
      requestHash: input.requestHash,
      state: "processing",
      leaseToken: input.operationId,
      leaseExpiresAtMs: input.nowMs + input.leaseDurationMs,
      expiresAtMs: input.nowMs + input.retentionMs,
    });

    return { kind: "started", id: key, leaseToken: input.operationId };
  }

  async complete(input: IdempotencyStoreCompleteInput): Promise<boolean> {
    const record = this.records.get(input.id);
    if (!record || record.state !== "processing" || record.leaseToken !== input.leaseToken) {
      return false;
    }

    record.state = "completed";
    record.responseStatus = input.status;
    record.responseBodyJson = input.bodyJson;
    record.leaseExpiresAtMs = 0;
    record.expiresAtMs = input.expiresAtMs;
    return true;
  }

  async fail(input: IdempotencyStoreFailInput): Promise<boolean> {
    const record = this.records.get(input.id);
    if (!record || record.state !== "processing" || record.leaseToken !== input.leaseToken) {
      return false;
    }

    record.state = "failed";
    record.leaseExpiresAtMs = 0;
    return true;
  }
}
