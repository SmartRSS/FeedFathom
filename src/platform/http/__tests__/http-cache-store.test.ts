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

test("deletes malformed cached response projections before use", async () => {
  const url = "https://1.1.1.1/feed";
  const key = `http-cache:${Buffer.from(url).toString("base64url")}`;
  const valid = {
    body: Buffer.from("cached").toString("base64"),
    expiresAt: Date.now() + 60_000,
    headers: [["cache-control", "max-age=60"]],
    status: 200,
    url,
  };
  const malformedEntries = [
    { ...valid, body: "not-base64" },
    { ...valid, expiresAt: null },
    { ...valid, headers: [["missing-value"]] },
    { ...valid, status: null },
    { ...valid, body: "", status: 304 },
    { ...valid, url: "file:///tmp/feed" },
    { ...valid, extra: true },
  ];

  await Promise.all(
    malformedEntries.map(async (entry) => {
      const fakeRedis = redis();
      fakeRedis.values.set(key, JSON.stringify(entry));
      const client = new HttpClient(fakeRedis, {
        transport: queuedTransport([
          nativeResponse("fresh", {
            headers: { "cache-control": "max-age=60" },
          }),
        ]),
      });

      expect(text(await client.get(url))).toBe("fresh");
      expect(fakeRedis.deleted).toEqual([key]);
    }),
  );
});

test("deletes oversized Redis wire and base64 cache entries before decoding", async () => {
  const url = "https://1.1.1.1/feed";
  const key = `http-cache:${Buffer.from(url).toString("base64url")}`;
  const entries = [
    "☃".repeat(2_400_000),
    JSON.stringify({
      body: Buffer.alloc(maximumFeedBodyBytes + 1).toString("base64"),
      expiresAt: Date.now() + 60_000,
      headers: [],
      status: 200,
      url,
    }),
  ];

  /* eslint-disable no-await-in-loop -- Cache cases reuse a large fixture one at a time. */
  for (const entry of entries) {
    const fakeRedis = redis();
    fakeRedis.values.set(key, entry);
    const client = new HttpClient(fakeRedis, {
      transport: queuedTransport([nativeResponse("fresh")]),
    });

    expect(text(await client.get(url))).toBe("fresh");
    expect(fakeRedis.deleted).toContain(key);
  }
  /* eslint-enable no-await-in-loop */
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
