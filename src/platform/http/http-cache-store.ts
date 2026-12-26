import {
  type CachedMeta,
  type CachedResponse,
  cachedMeta,
} from "#platform/http/http-cache-policy.ts";
import type { RequestDeadline } from "#platform/http/request-deadline.ts";
import { parseHttpUrl } from "#platform/http/http-native-transport.ts";

export type HttpRedis = {
  del(key: string): Promise<number>;
  get(key: string): Promise<null | string>;
  getBuffer(key: string): Promise<null | Uint8Array<ArrayBuffer>>;
  send(command: string, args: string[]): Promise<unknown>;
  set(
    key: string,
    value: string | Uint8Array,
    ...options: Array<number | string>
  ): Promise<null | string>;
};

const cacheMetaPrefix = "http-cache-meta:";
const cacheBodyPrefix = "http-cache-body:";
const cacheLockPrefix = "http-cache-lock:";
const cacheRetentionMs = 7 * 24 * 60 * 60_000;
export const maximumFeedBodyBytes = 24 * 1024 * 1024;
export const maximumFeedBodyMebibytes = maximumFeedBodyBytes / (1024 * 1024);
const maximumCacheMetaCharacters = 64 * 1024;

const retentionMs = ({ expiresAt }: CachedMeta): number =>
  Math.max(0, expiresAt - Date.now()) + cacheRetentionMs;

const releaseCacheLockScript =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export class HttpCacheStore {
  constructor(
    private readonly redis: HttpRedis,
    private readonly deadlineMs: number,
  ) {}

  async acquireCacheLock(
    url: string,
    deadline: RequestDeadline,
  ): Promise<{ key: string; token: string }> {
    const lock = {
      key: `${cacheLockPrefix}${this.cacheKey(url)}`,
      token: Bun.randomUUIDv7(),
    };
    /* eslint-disable no-await-in-loop -- The lock must be acquired before the cache is read. */
    for (;;) {
      const setting = this.redis.set(
        lock.key,
        lock.token,
        "PX",
        (this.deadlineMs + 5_000).toString(),
        "NX",
      );
      try {
        if ((await deadline.run(setting)) === "OK") return lock;
      } catch (error) {
        void setting.then(
          (late) => {
            if (late === "OK") this.sendRelease(lock).catch(() => undefined);
          },
          () => undefined,
        );
        throw error;
      }
      await deadline.sleep(25);
    }
    /* eslint-enable no-await-in-loop */
  }

  async releaseCacheLock(
    lock: { key: string; token: string },
    deadline: RequestDeadline,
  ): Promise<void> {
    try {
      await deadline.run(this.sendRelease(lock));
    } catch {}
  }

  private sendRelease(lock: { key: string; token: string }): Promise<unknown> {
    return this.redis.send("EVAL", [
      releaseCacheLockScript,
      "1",
      lock.key,
      lock.token,
    ]);
  }

  async getCached(
    url: string,
    deadline: RequestDeadline,
  ): Promise<CachedMeta | undefined> {
    const [metaKey, bodyKey] = this.entryKeys(url);
    const [metaRaw, bodyLength] = await deadline.run(
      Promise.all([
        this.redis.get(metaKey),
        this.redis.send("STRLEN", [bodyKey]).then(Number),
      ]),
    );
    if (metaRaw === null && bodyLength === 0) return undefined;
    if (
      metaRaw !== null &&
      bodyLength > 0 &&
      Buffer.byteLength(metaRaw) <= maximumCacheMetaCharacters &&
      bodyLength <= maximumFeedBodyBytes
    ) {
      try {
        const parsed: unknown = JSON.parse(metaRaw);
        if (cachedMeta.allows(parsed)) {
          parseHttpUrl(parsed.url);
          return parsed;
        }
      } catch {}
    }
    await this.delete(url, deadline);
    return undefined;
  }

  async getBody(
    url: string,
    deadline: RequestDeadline,
  ): Promise<Buffer | undefined> {
    const [, bodyKey] = this.entryKeys(url);
    const raw = await deadline.run(this.redis.getBuffer(bodyKey));
    return raw === null
      ? undefined
      : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }

  async saveRevalidated(
    url: string,
    meta: CachedMeta,
    deadline: RequestDeadline,
  ): Promise<void> {
    const [metaKey, bodyKey] = this.entryKeys(url);
    const metaJson = JSON.stringify(meta);
    if (Buffer.byteLength(metaJson) > maximumCacheMetaCharacters) {
      await this.delete(url, deadline);
      return;
    }
    const ttlMs = retentionMs(meta);
    const kept = await deadline.run(
      this.redis.send("PEXPIRE", [bodyKey, ttlMs.toString()]),
    );
    if (Number(kept) === 0) {
      await this.delete(url, deadline);
      return;
    }
    await deadline.run(this.redis.set(metaKey, metaJson, "PX", ttlMs));
  }

  async saveCached(
    url: string,
    response: CachedResponse,
    deadline: RequestDeadline,
  ): Promise<void> {
    const [metaKey, bodyKey] = this.entryKeys(url);
    const ttlMs = retentionMs(response);
    const { body, ...meta } = response;
    const metaJson = JSON.stringify(meta);
    if (
      Buffer.byteLength(metaJson) > maximumCacheMetaCharacters ||
      body.byteLength > maximumFeedBodyBytes
    ) {
      await this.delete(url, deadline);
      return;
    }
    await deadline.run(this.redis.del(metaKey));
    await deadline.run(this.redis.set(bodyKey, body, "PX", ttlMs));
    await deadline.run(this.redis.set(metaKey, metaJson, "PX", ttlMs));
  }

  async delete(url: string, deadline: RequestDeadline): Promise<void> {
    await deadline.run(
      Promise.all(this.entryKeys(url).map((key) => this.redis.del(key))),
    );
  }

  private entryKeys(url: string): [meta: string, body: string] {
    const suffix = this.cacheKey(url);
    return [`${cacheMetaPrefix}${suffix}`, `${cacheBodyPrefix}${suffix}`];
  }

  private cacheKey(url: string): string {
    return Buffer.from(url).toString("base64url");
  }
}
