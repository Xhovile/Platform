# HTTP

Reusable HTTP-layer infrastructure for Xhovile applications.

## Idempotency

The idempotency module is storage-independent. Applications provide an
IdempotencyStore and define their own scope, authenticated principal, and
request fingerprint.

Public import:

\`\`\`ts
import {
  beginIdempotentOperation,
  completeIdempotentOperation,
  failIdempotentOperation,
  hashIdempotencyRequest,
  FirestoreIdempotencyStore,
} from "@xhovile/platform/idempotency";
\`\`\`

The core supports duplicate detection, stable request fingerprints,
completed-response replay, processing leases, lease recovery, and conflict
detection when the same key is used with a different payload.

### Firestore

FirestoreIdempotencyStore uses a transaction to atomically claim or recover
an operation. Configure a Firestore TTL policy on its expiresAt field to
automatically reclaim expired documents.

For critical Firestore business mutations, call
completeIdempotentOperation with the active Firestore transaction. The adapter
reads and validates the lease before queuing the completion write. Call it
before any writes in that transaction, because Firestore requires transaction
reads to occur before writes. This commits the business mutation and replayable
response together.

### PostgreSQL

PostgresIdempotencyStore accepts an injected pg-compatible pool and does not
create tables during application requests. Apply POSTGRES_IDEMPOTENCY_SCHEMA
through the consuming application's migration process.

### Memory

MemoryIdempotencyStore is process-local and intended for tests or development.
It is not a distributed production store.

## Integration boundary

Applications own routes, authentication, authorization, request validation,
business mutations, and storage configuration. Platform owns the reusable
contracts, adapters, and concurrency semantics.

## Safety

A request key is scoped by application operation and authenticated principal.
Never use an untrusted client-supplied user identifier as the principal.
Do not share a cache or idempotency namespace across applications unless the
shared identity and isolation rules are explicitly designed.
