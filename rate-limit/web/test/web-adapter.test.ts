import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStore, RateLimiter, fixedWindowPolicy } from "../../src/index.js";
import { rateLimitRequest } from "../index.js";

test("Web adapter returns a standards-friendly 429 response with retry headers", async () => {
  const limiter = new RateLimiter(
    fixedWindowPolicy({
      name: "web-test",
      limit: 1,
      windowMs: 60_000,
      key: "ip",
    }),
    new MemoryStore(),
    { now: () => 60_000 },
  );
  const request = new Request("https://example.test/api/search");

  assert.equal(await rateLimitRequest(request, limiter, { ip: "192.0.2.10" }), null);

  const response = await rateLimitRequest(request, limiter, { ip: "192.0.2.10" });
  assert.ok(response);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("RateLimit-Limit"), "1");
  assert.equal(response.headers.get("RateLimit-Remaining"), "0");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.ok(Number(response.headers.get("Retry-After")) >= 1);
  assert.deepEqual(await response.json(), {
    error: "Too Many Requests",
    message: "Rate limit exceeded. Please retry later.",
    retryAfter: 60,
  });
});

test("Web adapter separates default route keys by HTTP method", async () => {
  const limiter = new RateLimiter(
    fixedWindowPolicy({
      name: "route-test",
      limit: 1,
      windowMs: 60_000,
      key: "route",
    }),
    new MemoryStore(),
  );
  const getRequest = new Request("https://example.test/api/items");
  const postRequest = new Request("https://example.test/api/items", { method: "POST" });

  assert.equal(await rateLimitRequest(getRequest, limiter), null);
  assert.equal((await rateLimitRequest(getRequest, limiter))?.status, 429);
  assert.equal(await rateLimitRequest(postRequest, limiter), null);
});

test("Web adapter returns 503 when a fail-closed backing store is unavailable", async () => {
  const limiter = new RateLimiter(
    fixedWindowPolicy({
      name: "unavailable",
      limit: 5,
      windowMs: 60_000,
      key: "ip",
    }),
    { increment: async () => { throw new Error("redis unavailable"); } },
  );
  const response = await rateLimitRequest(
    new Request("https://example.test/api/login"),
    limiter,
    { ip: "192.0.2.11" },
  );

  assert.ok(response);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "Rate limiting is temporarily unavailable.",
    code: "RATE_LIMIT_UNAVAILABLE",
  });
});
