import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore, RateLimiter, perMinutePolicy } from '@xhovile/platform/rate-limit';
import { rateLimit } from '@xhovile/platform/rate-limit/express';
import { RedisStore } from '@xhovile/platform/rate-limit/redis';
import { rateLimitRequest } from '@xhovile/platform/rate-limit/web';
import { MemoryCache } from '@xhovile/platform/cache';
import { BrowserCache } from '@xhovile/platform/cache/browser';
import { RedisCache } from '@xhovile/platform/cache/redis';
import {
  FirestoreIdempotencyStore,
  MemoryIdempotencyStore,
  PostgresIdempotencyStore,
  hashIdempotencyRequest,
} from '@xhovile/platform/idempotency';

test('package exports resolve for consumers', async () => {
  const limiter = new RateLimiter(
    perMinutePolicy('consumer-test', 1, 'user'),
    new MemoryStore(),
  );

  assert.equal((await limiter.check({ userId: 'consumer' })).allowed, true);
  assert.equal(typeof rateLimit, 'function');
  assert.equal(typeof RedisStore, 'function');
  assert.equal(typeof rateLimitRequest, 'function');
  assert.equal(typeof MemoryCache, 'function');
  assert.equal(typeof BrowserCache, 'function');
  assert.equal(typeof RedisCache, 'function');
  assert.equal(typeof FirestoreIdempotencyStore, 'function');
  assert.equal(typeof MemoryIdempotencyStore, 'function');
  assert.equal(typeof PostgresIdempotencyStore, 'function');
  assert.equal(typeof hashIdempotencyRequest, 'function');
});
