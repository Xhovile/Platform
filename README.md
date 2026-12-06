# Xhovile Platform

Shared infrastructure for Xhovile applications. Capabilities are implemented
once, tested independently, and consumed by multiple products. Applications
own their identity, data, route policies, and provider configuration.

## Capabilities

### Authentication — Passkeys / WebAuthn

The passkeys package provides reusable server and browser WebAuthn flows,
credential verification, and ceremony handling. It is intentionally separate
from application-specific identity and session handling.

### Authentication — OTP

The OTP package provides secure one-time-password generation, challenge
semantics, persistence and delivery contracts, rate-limit integration, and
delivery-provider abstractions. Applications own challenge storage,
credentials, templates, and identity mapping.

### Global rate limiting

Import from \`@xhovile/platform/rate-limit\`. Policies remain application-owned.
The Redis store provides atomic fixed-window counters shared across application
instances. Platform includes Express and Web Request/Response adapters:

\`\`\`ts
import { RateLimiter, fixedWindowPolicy } from "@xhovile/platform/rate-limit";
import { RedisStore } from "@xhovile/platform/rate-limit/redis";
import { rateLimitRequest } from "@xhovile/platform/rate-limit/web";
\`\`\`

### Distributed caching

Platform provides process-local MemoryCache, browser-local BrowserCache, and
RedisCache for cross-instance sharing:

\`\`\`ts
import { RedisCache } from "@xhovile/platform/cache/redis";
\`\`\`

RedisCache supports JSON values, TTL, prefix invalidation, clear, and
cache-aside loading with per-process concurrent-miss coalescing. Applications
must use distinct Redis prefixes. Cache entries are never an authorization
source of truth.

### Global idempotency

Import from \`@xhovile/platform/idempotency\`. The core provides stable request
fingerprinting, duplicate-request detection, completed-response replay,
processing leases, safe recovery, and key/payload conflict detection.
FirestoreIdempotencyStore and PostgresIdempotencyStore keep persistence
provider-specific and outside the core.

For Firestore mutations, complete the idempotency response within the same
Firestore transaction as the business write. External operations such as
Cloudinary require a separate durable state machine or outbox; a Firestore
transaction cannot make an external API call atomic.

## Isolation model

Global means shared across instances of one application. It does not mean
WarmHeart, BuyMesho, and other products share user records, counters, cache
entries, or idempotency results. Each consumer must use application-specific
Redis prefixes and idempotency scopes.

## Package and distribution

The package remains marked private for registry publishing. Consumers may use
the public Platform repository as a Git dependency pinned to an exact commit,
or the organization may configure an authenticated private package registry.
Do not use a moving branch reference in production dependencies.

## Development

\`\`\`sh
npm install
npm run build
npm test
\`\`\`

The TypeScript build covers every public module and its package export tests.
