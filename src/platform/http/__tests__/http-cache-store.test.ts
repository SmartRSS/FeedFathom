import { expect, test } from "bun:test";
import { Readable } from "node:stream";
import { HttpClient } from "#platform/http/http-client.ts";
import {
  HttpCacheStore,
  type HttpRedis,
  maximumFeedBodyBytes,
} from "#platform/http/http-cache-store.ts";
import { RequestDeadline } from "#platform/http/request-deadline.ts";
import { createFakeHttpRedis } from "#platform/http/__tests__/fake-http-redis.ts";
import {
  type NativeHttpResponse,
  type NativeHttpTransport,
} from "#platform/http/http-native-transport.ts";

const text = (response: { data: ArrayBuffer }) =>
  new TextDecoder().decode(response.data);

const redis = createFakeHttpRedis;

function nativeResponse(
  content: string | Uint8Array,
  options: {
    headers?: HeadersInit;
    onDestroy?: () => void;
    status?: number;
    url?: string;
  } = {},
): NativeHttpResponse {
  const body = Readable.from([content]);
  return {
    body,
    destroy() {
      options.onDestroy?.();
      body.destroy();
    },
    headers: new Headers(options.headers),
    status: options.status ?? 200,
    url: options.url ?? "https://1.1.1.1/feed",
  };
}

function queuedTransport(responses: NativeHttpResponse[]): NativeHttpTransport {
  return async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected HTTP request");
    return response;
  };
}

const url = "https://1.1.1.1/feed";
const suffix = Buffer.from(url).toString("base64url");
const metaKey = `http-cache-meta:${suffix}`;
const bodyKey = `http-cache-body:${suffix}`;
const validMeta = {
  expiresAt: Date.now() + 3_600_000,
  headers: [["cache-control", "max-age=3600"]],
  status: 200,
  url,
};

function cachedIn(meta: unknown, body: Uint8Array<ArrayBuffer> | undefined) {
  const fakeRedis = redis();
  if (meta !== undefined) fakeRedis.values.set(metaKey, JSON.stringify(meta));
  if (body !== undefined) fakeRedis.buffers.set(bodyKey, body);
  const client = new HttpClient(fakeRedis, {
    transport: queuedTransport([nativeResponse("fresh")]),
  });
  return { client, fakeRedis };
}

const cachedBody = new TextEncoder().encode("cached");

test("answers from a valid cached entry", async () => {
  const { client, fakeRedis } = cachedIn(validMeta, cachedBody);
  expect(text(await client.get(url))).toBe("cached");
  expect(fakeRedis.deleted).toEqual([]);
});

test.each([
  ["no expiry", { ...validMeta, expiresAt: null }, cachedBody],
  ["a malformed header", { ...validMeta, headers: [["x"]] }, cachedBody],
  ["no status", { ...validMeta, status: null }, cachedBody],
  ["a status other than 200", { ...validMeta, status: 304 }, cachedBody],
  ["a URL that isn't http", { ...validMeta, url: "file:///x" }, cachedBody],
  ["an unknown field", { ...validMeta, extra: true }, cachedBody],
  ["no body", validMeta, undefined],
  ["no metadata", undefined, cachedBody],
  [
    "oversized metadata",
    { ...validMeta, headers: [["x", "y".repeat(64 * 1024)]] },
    cachedBody,
  ],
  ["an oversized body", validMeta, new Uint8Array(maximumFeedBodyBytes + 1)],
])("drops a cached entry with %s and fetches", async (_name, meta, body) => {
  const { client, fakeRedis } = cachedIn(meta, body);
  expect(text(await client.get(url))).toBe("fresh");
  expect(fakeRedis.deleted.slice(0, 2)).toEqual([metaKey, bodyKey]);
});

test("a cache lock Redis grants after the request gave up is released at once", async () => {
  const fake = redis();
  const granted = Promise.withResolvers<void>();
  const slowRedis: HttpRedis = {
    ...fake,
    async set(key, value, ...options) {
      await granted.promise;
      return fake.set(key, value, ...options);
    },
  };
  const client = new AbortController();
  const deadline = new RequestDeadline(30_000, client.signal);

  const acquiring = new HttpCacheStore(slowRedis, 30_000).acquireCacheLock(
    "https://feed.example/rss",
    deadline,
  );
  client.abort(new Error("gone"));
  await expect(acquiring).rejects.toThrow("gone");
  granted.resolve();
  await Bun.sleep(0);
  deadline.dispose();

  expect(
    [...fake.values.keys()].filter((key) => key.startsWith("http-cache-lock:")),
  ).toEqual([]);
});
