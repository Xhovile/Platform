import type { Cache, CacheSetOptions } from "../src/contracts.js";

export type RedisCacheClient = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  del(keys: string | string[]): Promise<number>;
  scan(
    cursor: string,
    options: { MATCH: string; COUNT: number },
  ): Promise<{ cursor: string | number; keys: string[] }>;
};

export type RedisCacheOptions = {
  /** Namespace shared by all instances of the same application. */
  prefix?: string;
  /** Approximate number of keys scanned per Redis SCAN call. */
  scanCount?: number;
};

function escapeRedisGlob(value: string): string {
  return value.replace(/[\\*?\[\]]/g, (character) => "\\" + character);
}

/**
 * Redis-backed distributed TTL cache.
 *
 * The client is injected and should be shared with other Redis-backed Platform
 * services where practical. The default namespace prevents key collisions
 * with other applications and infrastructure capabilities.
 */
export class RedisCache implements Cache {
  private readonly prefix: string;
  private readonly scanCount: number;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly keyVersions = new Map<string, number>();
  private generation = 0;

  constructor(
    private readonly client: RedisCacheClient,
    options: RedisCacheOptions = {},
  ) {
    const prefix = options.prefix ?? "xhovile:cache";
    if (!prefix.trim()) throw new Error("Redis cache prefix must not be empty.");

    const scanCount = options.scanCount ?? 100;
    if (!Number.isSafeInteger(scanCount) || scanCount < 1) {
      throw new Error("Redis cache scanCount must be a positive safe integer.");
    }

    this.prefix = prefix.replace(/:+$/, "") + ":";
    this.scanCount = scanCount;
  }

  async get<T>(key: string): Promise<T | undefined> {
    this.validateKey(key);
    const stored = await this.client.get(this.redisKey(key));
    if (stored === null) return undefined;

    try {
      return JSON.parse(stored) as T;
    } catch {
      await this.client.del(this.redisKey(key));
      return undefined;
    }
  }

  async set<T>(key: string, value: T, options: CacheSetOptions): Promise<void> {
    this.validateKey(key);
    this.validateTtl(options.ttlMs);

    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      throw new TypeError("Redis cache values must be JSON-serializable.");
    }

    this.invalidateInFlightKey(key);
    await this.writeSerialized(key, serialized, options.ttlMs);
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined;
  }

  async delete(key: string): Promise<boolean> {
    this.validateKey(key);
    this.invalidateInFlightKey(key);
    return (await this.client.del(this.redisKey(key))) > 0;
  }

  async invalidate(prefix: string): Promise<number> {
    if (!prefix.trim()) {
      throw new Error("Redis cache invalidation prefix must not be empty.");
    }

    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) this.invalidateInFlightKey(key);
    }

    return this.deleteByPattern(this.prefix + escapeRedisGlob(prefix) + "*");
  }

  getOrSet<T>(
    key: string,
    loader: () => Promise<T>,
    options: CacheSetOptions,
  ): Promise<T> {
    this.validateKey(key);
    this.validateTtl(options.ttlMs);

    const current = this.inFlight.get(key);
    if (current) return current as Promise<T>;

    const generation = this.generation;
    const version = this.keyVersions.get(key) ?? 0;
    let resolveLoad!: (value: T) => void;
    let rejectLoad!: (reason: unknown) => void;
    const pending = new Promise<T>((resolve, reject) => {
      resolveLoad = resolve;
      rejectLoad = reject;
    });

    // Register before the first await so invalidate() can see even a load
    // that is still checking Redis for an existing value.
    this.inFlight.set(key, pending);

    void (async () => {
      try {
        const cached = await this.get<T>(key);
        if (
          cached !== undefined &&
          generation === this.generation &&
          version === (this.keyVersions.get(key) ?? 0)
        ) {
          resolveLoad(cached);
          return;
        }

        const value = await loader();
        if (
          generation === this.generation &&
          version === (this.keyVersions.get(key) ?? 0)
        ) {
          const serialized = JSON.stringify(value);
          if (typeof serialized !== "string") {
            throw new TypeError("Redis cache values must be JSON-serializable.");
          }
          await this.writeSerialized(key, serialized, options.ttlMs);
        }
        resolveLoad(value);
      } catch (error) {
        rejectLoad(error);
      } finally {
        if (this.inFlight.get(key) === pending) {
          this.inFlight.delete(key);
          this.keyVersions.delete(key);
        }
      }
    })();

    return pending;
  }

  async clear(): Promise<void> {
    this.generation += 1;
    this.inFlight.clear();
    this.keyVersions.clear();
    await this.deleteByPattern(this.prefix + "*");
  }

  private async deleteByPattern(pattern: string): Promise<number> {
    let cursor = "0";
    let removed = 0;

    do {
      const result = await this.client.scan(cursor, {
        MATCH: pattern,
        COUNT: this.scanCount,
      });
      cursor = String(result.cursor);

      if (result.keys.length > 0) {
        for (let offset = 0; offset < result.keys.length; offset += 500) {
          removed += await this.client.del(result.keys.slice(offset, offset + 500));
        }
      }
    } while (cursor !== "0");

    return removed;
  }

  private async writeSerialized(key: string, serialized: string, ttlMs: number): Promise<void> {
    await this.client.set(this.redisKey(key), serialized, {
      PX: Math.max(1, Math.ceil(ttlMs)),
    });
  }

  private redisKey(key: string): string {
    return this.prefix + key;
  }

  private invalidateInFlightKey(key: string): void {
    if (!this.inFlight.has(key)) return;
    this.keyVersions.set(key, (this.keyVersions.get(key) ?? 0) + 1);
  }

  private validateKey(key: string): void {
    if (!key.trim()) throw new Error("Redis cache key must not be empty.");
  }

  private validateTtl(ttlMs: number): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Redis cache TTL must be a positive finite number.");
    }
  }
}
