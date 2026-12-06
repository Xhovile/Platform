import {
  RateLimitStoreUnavailableError,
  type RateLimitContext,
  type RateLimitResult,
} from "../src/contracts.js";
import type { RateLimiter } from "../src/limiter.js";

export type RateLimitWebOptions = {
  /** HTTP status used when the store is unavailable under a fail-closed policy. */
  storeUnavailableStatus?: number;
};

function responseHeaders(result: RateLimitResult): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "RateLimit-Limit": String(result.limit),
    "RateLimit-Remaining": String(result.remaining),
    "RateLimit-Reset": String(Math.ceil(result.resetAt / 1_000)),
  });

  if (!result.allowed) {
    headers.set("Retry-After", String(Math.max(1, Math.ceil(result.retryAfterMs / 1_000))));
  }

  if (result.degraded) headers.set("RateLimit-Degraded", "true");
  return headers;
}

/**
 * Next.js-compatible Web Request/Response adapter.
 *
 * Return the Response to stop request processing, or null to continue. The
 * route remains responsible for selecting the policy and trusted identity.
 */
export async function rateLimitRequest(
  request: Request,
  limiter: RateLimiter,
  context: RateLimitContext = {},
  options: RateLimitWebOptions = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  const route = context.route ?? request.method.toUpperCase() + " " + url.pathname;

  try {
    const result = await limiter.check({ ...context, route });
    if (result.allowed) return null;

    const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1_000));
    return Response.json(
      {
        error: "Too Many Requests",
        message: "Rate limit exceeded. Please retry later.",
        retryAfter,
      },
      { status: 429, headers: responseHeaders(result) },
    );
  } catch (error) {
    if (!(error instanceof RateLimitStoreUnavailableError)) throw error;

    return Response.json(
      {
        error: "Rate limiting is temporarily unavailable.",
        code: "RATE_LIMIT_UNAVAILABLE",
      },
      {
        status: options.storeUnavailableStatus ?? 503,
        headers: { "Cache-Control": "no-store", "Retry-After": "1" },
      },
    );
  }
}
