# Rate Limit

Reusable, application-agnostic request rate-limiting capability for Xhovile applications.

## Purpose

The module separates policy, counter storage, and HTTP integration so each
consuming application can choose its own limits and infrastructure.

## Core contract

The module exposes:

- \`RateLimitPolicy\` — request limit and fixed-window duration.
- \`RateLimitStore\` — atomic counter persistence.
- \`RateLimitContext\` — application-provided identity and request context.
- \`RateLimitKeyStrategy\` — \`ip\`, \`user\`, \`ip+user\`, \`route\`, and \`custom\`.
- \`RateLimitResult\` — allowance, remaining quota, reset time, retry delay, and degraded state.

The consuming application chooses the policy. Platform supplies the reusable
mechanism. Limits are not shared between applications unless an application
deliberately configures shared keys and namespaces.

## Storage

### Memory

The in-memory store is useful for local development and tests. It is
process-local and must not be used where counters need to be shared across
application instances.

### Redis

The Redis adapter uses one atomic Lua script to increment a fixed-window
counter and set its expiry. A shared Redis deployment makes counters consistent
across horizontally scaled application instances. Give each application a
distinct key prefix.

## HTTP adapters

- \`@xhovile/platform/rate-limit/express\` provides the Express middleware.
- \`@xhovile/platform/rate-limit/web\` provides a framework-independent
  Web Request/Response adapter for Next.js route handlers and other Fetch API
  runtimes.

The Web adapter returns a 429 Response when a policy rejects a request, a 503
Response when the configured fail-closed store is unavailable, and null when
the request may continue. It derives a method/path route key only when the
consumer does not supply an explicit route.

## Security and operational requirements

- Derive client IP only from trusted hosting headers.
- Do not treat rate limiting as a replacement for authentication,
  authorization, validation, or fraud controls.
- Choose fail-open or fail-closed behavior for each policy according to risk.
- Authentication-sensitive operations should generally fail closed.
- Avoid putting raw sensitive identifiers into Redis keys.
- Rejected requests expose retry information without leaking storage details.

## Testing requirements

Test fixed-window boundaries, concurrent increments, identity isolation,
Redis atomicity, store failure modes, HTTP response headers, and independent
application namespaces.

## Status

**Reusable core, Redis storage, Express adapter, and Web Request/Response
adapter implemented. Consumer-specific policy configuration remains with
each application.**
