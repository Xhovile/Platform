import assert from "node:assert/strict";
import test from "node:test";
import { RedisCache } from "../index.js";
import type { RedisCacheClient } from "../store.js";

class FakeRedis implements RedisCacheClient {
  readonly values = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async get(key: string): Promise<string | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, options: { PX: number }): Promise<string> {
    this.values.set(key, { value, expiresAt: this.now() + options.PX });
    return "OK";
  }

  async del(keys: string | string[]): Promise<number> {
    const list = Array.isArray(keys) ? keys : [keys];
    let removed = 0;
    for (const key of list) {
      if (this.values.delete(key)) removed += 1;
    }
    return removed;
  }

  async scan(
    _cursor: string,
    options: { MATCH: string; COUNT: number },
  ): Promise<{ cursor: string; keys: string[] }> {
    const prefix = options.MATCH.endsWith("*")
      ? options.MATCH.slice(0, -1)
      : options.MATCH;
    return {
      cursor: "0",
      keys: [...this.values.keys()].filter((key) => key.startsWith(prefix)),
    };
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test("Redis cache stores JSON values and respects TTL", async () => {
  let now = 1_000;
  const redis = new FakeRedis(() => now);
  const cache = new RedisCache(redis, { prefix: "warmheart:cache" });

  await cache.set("public:announcements", [{ id: "a1" }], { ttlMs: 500 });
  assert.deepEqual(await cache.get("public:announcements"), [{ id: "a1" }]);
  assert.equal(await cache.has("public:announcements"), true);

  now += 501;
  assert.equal(await cache.get("public:announcements"), undefined);
  assert.equal(await cache.has("public:announcements"), false);
});

test("Redis cache isolates namespaces and invalidates keys by prefix", async () => {
  const redis = new FakeRedis();
  const warmHeart = new RedisCache(redis, { prefix: "warmheart:cache" });
  const anotherApp = new RedisCache(redis, { prefix: "another-app:cache" });

  await warmHeart.set("public:announcements:list", ["a"], { ttlMs: 10_000 });
  await warmHeart.set("public:announcements:detail:a", { id: "a" }, { ttlMs: 10_000 });
  await warmHeart.set("public:visa:list", ["v"], { ttlMs: 10_000 });
  await anotherApp.set("public:announcements:list", ["other"], { ttlMs: 10_000 });

  assert.equal(await warmHeart.invalidate("public:announcements:"), 2);
  assert.equal(await warmHeart.get("public:announcements:list"), undefined);
  assert.deepEqual(await warmHeart.get("public:visa:list"), ["v"]);
  assert.deepEqual(await anotherApp.get("public:announcements:list"), ["other"]);
});

test("getOrSet coalesces concurrent misses", async () => {
  const cache = new RedisCache(new FakeRedis());
  let loads = 0;
  const loader = async () => {
    loads += 1;
    await Promise.resolve();
    return { value: 42 };
  };

  const values = await Promise.all([
    cache.getOrSet("shared", loader, { ttlMs: 10_000 }),
    cache.getOrSet("shared", loader, { ttlMs: 10_000 }),
    cache.getOrSet("shared", loader, { ttlMs: 10_000 }),
  ]);

  assert.equal(loads, 1);
  assert.deepEqual(values, [{ value: 42 }, { value: 42 }, { value: 42 }]);
});

test("invalidate prevents an older in-flight load from repopulating Redis", async () => {
  const cache = new RedisCache(new FakeRedis());
  const pendingLoad = deferred<string>();

  const pending = cache.getOrSet(
    "public:announcements:latest",
    () => pendingLoad.promise,
    { ttlMs: 10_000 },
  );
  await Promise.resolve();
  await cache.invalidate("public:announcements:");
  pendingLoad.resolve("stale");

  assert.equal(await pending, "stale");
  assert.equal(await cache.get("public:announcements:latest"), undefined);
});

test("clear only removes entries in the configured namespace", async () => {
  const redis = new FakeRedis();
  const cache = new RedisCache(redis, { prefix: "warmheart:cache" });
  const other = new RedisCache(redis, { prefix: "other:cache" });

  await cache.set("one", 1, { ttlMs: 10_000 });
  await other.set("one", 2, { ttlMs: 10_000 });
  await cache.clear();

  assert.equal(await cache.get("one"), undefined);
  assert.equal(await other.get("one"), 2);
});

test("rejects empty keys, prefixes, invalid TTLs and non-serializable values", async () => {
  const cache = new RedisCache(new FakeRedis());

  await assert.rejects(cache.get(" "), /key must not be empty/);
  await assert.rejects(cache.invalidate(" "), /prefix must not be empty/);
  await assert.rejects(cache.set("key", "value", { ttlMs: 0 }), /TTL must be a positive finite number/);
  await assert.rejects(cache.set("key", undefined, { ttlMs: 100 }), /JSON-serializable/);
  assert.throws(() => new RedisCache(new FakeRedis(), { prefix: " " }), /prefix must not be empty/);
});
