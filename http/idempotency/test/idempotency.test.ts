import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beginIdempotentOperation,
  completeIdempotentOperation,
  failIdempotentOperation,
  hashIdempotencyRequest,
} from "../idempotency.js";
import { IdempotencyKeyConflictError, type IdempotencyStore } from "../contracts.js";
import { FirestoreIdempotencyStore } from "../firestore.js";
import { MemoryIdempotencyStore } from "../memory.js";
import { POSTGRES_IDEMPOTENCY_SCHEMA } from "../postgres.js";

function fixture(store: IdempotencyStore = new MemoryIdempotencyStore()) {
  const now = 10_000;
  return {
    store,
    now: () => now,
    input: {
      store,
      scope: "publication:create",
      key: "request-001",
      userId: "admin-001",
      requestHash: hashIdempotencyRequest({
        method: "POST",
        body: { title: "Announcement", type: "news" },
      }),
      now: () => now,
      leaseDurationMs: 100,
      retentionMs: 10_000,
    },
  };
}

class FakeFirestore {
  readonly records = new Map<string, Record<string, unknown>>();

  collection(name: string) {
    return {
      doc: (id: string) => ({ path: name + "/" + id }),
    };
  }

  async runTransaction<T>(
    callback: (transaction: {
      get(reference: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
      set(reference: unknown, value: Record<string, unknown>): void;
      update(reference: unknown, value: Record<string, unknown>): void;
    }) => Promise<T>,
  ): Promise<T> {
    const transaction = {
      get: async (reference: unknown) => {
        const path = (reference as { path: string }).path;
        const value = this.records.get(path);
        return {
          exists: value !== undefined,
          data: () => value ? { ...value } : undefined,
        };
      },
      set: (reference: unknown, value: Record<string, unknown>) => {
        const path = (reference as { path: string }).path;
        this.records.set(path, { ...value });
      },
      update: (reference: unknown, value: Record<string, unknown>) => {
        const path = (reference as { path: string }).path;
        const existing = this.records.get(path);
        if (!existing) throw new Error("missing fake Firestore document");
        this.records.set(path, { ...existing, ...value });
      },
    };
    return callback(transaction);
  }
}

test("request fingerprints ignore object key ordering", () => {
  assert.equal(
    hashIdempotencyRequest({ a: 1, nested: { x: 1, y: 2 } }),
    hashIdempotencyRequest({ nested: { y: 2, x: 1 }, a: 1 }),
  );
  assert.notEqual(
    hashIdempotencyRequest({ a: 1, b: 2 }),
    hashIdempotencyRequest({ a: 1, b: 3 }),
  );
});

test("a completed operation replays its original status and response body", async () => {
  const context = fixture();
  const started = await beginIdempotentOperation(context.input);
  assert.equal(started.kind, "started");
  if (started.kind !== "started") return;

  assert.equal(
    await completeIdempotentOperation({
      store: context.store,
      id: started.id,
      leaseToken: started.leaseToken,
      status: 201,
      body: { id: "publication-1", title: "Announcement" },
      now: context.now,
      retentionMs: 10_000,
    }),
    true,
  );

  const replay = await beginIdempotentOperation(context.input);
  assert.deepEqual(replay, {
    kind: "replay",
    status: 201,
    body: { id: "publication-1", title: "Announcement" },
  });
});

test("the same key with a different request fingerprint conflicts", async () => {
  const context = fixture();
  await beginIdempotentOperation(context.input);

  await assert.rejects(
    beginIdempotentOperation({
      ...context.input,
      requestHash: hashIdempotencyRequest({ method: "POST", body: { title: "Different" } }),
    }),
    (error: unknown) => error instanceof IdempotencyKeyConflictError,
  );
});

test("an active processing lease prevents a concurrent duplicate", async () => {
  const context = fixture();
  const started = await beginIdempotentOperation(context.input);
  assert.equal(started.kind, "started");

  const duplicate = await beginIdempotentOperation(context.input);
  assert.equal(duplicate.kind, "processing");
  if (duplicate.kind === "processing") assert.equal(duplicate.retryAfterMs, 100);
});

test("an expired lease can be reclaimed and a stale owner cannot complete it", async () => {
  const context = fixture();
  const first = await beginIdempotentOperation(context.input);
  assert.equal(first.kind, "started");
  if (first.kind !== "started") return;

  const recovered = await beginIdempotentOperation({
    ...context.input,
    now: () => 10_101,
  });
  assert.equal(recovered.kind, "started");
  if (recovered.kind !== "started") return;
  assert.notEqual(recovered.leaseToken, first.leaseToken);

  assert.equal(
    await completeIdempotentOperation({
      store: context.store,
      id: first.id,
      leaseToken: first.leaseToken,
      status: 201,
      body: { stale: true },
      now: () => 10_102,
    }),
    false,
  );
});

test("a failed operation releases its lease so the same request can be retried", async () => {
  const context = fixture();
  const started = await beginIdempotentOperation(context.input);
  assert.equal(started.kind, "started");
  if (started.kind !== "started") return;

  assert.equal(
    await failIdempotentOperation({
      store: context.store,
      id: started.id,
      leaseToken: started.leaseToken,
      now: context.now,
    }),
    true,
  );

  const retry = await beginIdempotentOperation(context.input);
  assert.equal(retry.kind, "started");
});

test("Firestore adapter stores and replays completion written in the business transaction", async () => {
  const database = new FakeFirestore();
  const store = new FirestoreIdempotencyStore(database);
  const context = fixture(store);

  const started = await beginIdempotentOperation(context.input);
  assert.equal(started.kind, "started");
  if (started.kind !== "started") return;

  await database.runTransaction(async (transaction) => {
    await completeIdempotentOperation({
      store,
      id: started.id,
      leaseToken: started.leaseToken,
      status: 201,
      body: { id: "firestore-publication-1" },
      transaction,
      now: context.now,
      retentionMs: 10_000,
    });
  });

  const replay = await beginIdempotentOperation(context.input);
  assert.deepEqual(replay, {
    kind: "replay",
    status: 201,
    body: { id: "firestore-publication-1" },
  });
});

test("Firestore adapter rejects stale transaction owners", async () => {
  const database = new FakeFirestore();
  const store = new FirestoreIdempotencyStore(database);
  const context = fixture(store);

  const started = await beginIdempotentOperation(context.input);
  assert.equal(started.kind, "started");
  if (started.kind !== "started") return;

  await assert.rejects(
    database.runTransaction(async (transaction) => {
      await completeIdempotentOperation({
        store,
        id: started.id,
        leaseToken: "not-the-current-lease",
        status: 201,
        body: { ok: true },
        transaction,
        now: context.now,
      });
    }),
    /lease is no longer owned/,
  );
});

test("PostgreSQL schema defines scoped uniqueness and expiry lookup", () => {
  assert.match(POSTGRES_IDEMPOTENCY_SCHEMA, /UNIQUE INDEX/);
  assert.match(POSTGRES_IDEMPOTENCY_SCHEMA, /scope, user_id, idempotency_key/);
  assert.match(POSTGRES_IDEMPOTENCY_SCHEMA, /expires_at_ms/);
});
