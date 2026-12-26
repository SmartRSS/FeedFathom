import { createServer } from "node:net";
import { expect, test } from "bun:test";
import { PassThrough, Readable } from "node:stream";
import { HttpClient } from "#platform/http/http-client.ts";
import { maximumFeedBodyBytes } from "#platform/http/http-cache-store.ts";
import { HttpRateLimiter } from "#platform/http/http-rate-limiter.ts";
import { RequestDeadline } from "#platform/http/request-deadline.ts";
import { createFakeHttpRedis } from "#platform/http/__tests__/fake-http-redis.ts";
import { HttpDeferredError } from "#platform/http/http-deferred-error.ts";
import {
  createNativeHttpTransport,
  dispatchNativeRequest,
  HttpPolicyError,
  HttpUnreachableError,
  type NativeHttpResponse,
  type NativeHttpTransport,
} from "#platform/http/http-native-transport.ts";

const text = (response: { data: ArrayBuffer }) =>
  new TextDecoder().decode(response.data);

const redis = createFakeHttpRedis;

const shortInterval = 200;
const shortIntervals = {
  background: shortInterval,
  interactive: shortInterval,
};

function slotLoggingRedis(log: string[]) {
  const store = redis();
  const slots = new Map<string, number[]>();
  return {
    ...store,
    async send(command: string, args: string[]) {
      const wait = await store.send(command, args);
      const [script = "", , key = ""] = args;
      if (script.includes("TIME") && wait === 0) {
        const host = key.replace("http-last-request:", "");
        log.push(`slot ${host}`);
        slots.set(host, [
          ...(slots.get(host) ?? []),
          Number(store.values.get(key)),
        ]);
      }
      return wait;
    },
    slots,
  };
}

function gaps(times: number[] = []): number[] {
  return times.slice(1).map((time, index) => time - times[index]!);
}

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

async function deferral(request: Promise<unknown>) {
  const error = await request.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof HttpDeferredError))
    throw new Error("Expected the request to be deferred", { cause: error });
  return error;
}

async function blockedUntil(
  store: ReturnType<typeof redis>,
  host: string,
): Promise<number | undefined> {
  const probe = new HttpClient(store, {
    intervalMs: { background: 0, interactive: 0 },
    transport: async (url) => nativeResponse("probe", { url }),
  });
  const error = await probe
    .get(`https://${host}/probe`, { priority: "background" })
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  if (error === undefined) return undefined;
  if (error instanceof HttpDeferredError) return error.retryAt;
  throw error;
}

function queuedTransport(
  responses: NativeHttpResponse[],
  onRequest?: (url: string) => void,
): NativeHttpTransport {
  return async (url) => {
    onRequest?.(url);
    const response = responses.shift();
    if (!response) throw new Error("Unexpected HTTP request");
    return response;
  };
}

test("caches fresh responses, retries transient failures, and defers background work", async () => {
  let requests = 0;
  const client = new HttpClient(redis(), {
    intervalMs: shortIntervals,
    transport: queuedTransport(
      [
        nativeResponse("unavailable", { status: 503 }),
        nativeResponse("feed", {
          headers: { "cache-control": "max-age=60" },
        }),
        nativeResponse("other"),
      ],
      () => requests++,
    ),
  });

  expect(text(await client.get("https://1.1.1.1/feed"))).toBe("feed");
  expect((await client.get("https://1.1.1.1/feed")).cached).toBe(true);
  expect(requests).toBe(2);

  const poller = new HttpClient(redis(), {
    transport: queuedTransport([nativeResponse("other")]),
  });
  await poller.get("https://8.8.8.8/other", { priority: "background" });
  await expect(
    poller.get("https://8.8.8.8/another", { priority: "background" }),
  ).rejects.toBeInstanceOf(HttpDeferredError);
});

test("skipCache sends validators and a 304 prevents another request while fresh", async () => {
  const sentHeaders: Headers[] = [];
  const modified = "Thu, 01 Jan 2026 12:00:00 GMT";
  const responses = [
    nativeResponse("cached-feed", {
      headers: {
        "cache-control": "max-age=30",
        etag: '"v1"',
        "last-modified": modified,
      },
    }),
    nativeResponse("", {
      headers: { "cache-control": "max-age=60" },
      status: 304,
    }),
  ];
  const client = new HttpClient(redis(), {
    intervalMs: shortIntervals,
    transport: async (_url, headers) => {
      sentHeaders.push(new Headers(headers));
      const response = responses.shift();
      if (!response) throw new Error("Unexpected HTTP request");
      return response;
    },
  });

  const url = "https://1.1.1.1/feed";
  const initialExpiry = (await client.get(url)).freshUntil ?? 0;
  sentHeaders.length = 0;

  const revalidated = await client.get(url, { skipCache: true });
  expect(text(revalidated)).toBe("cached-feed");
  expect(revalidated.cached).toBe(true);
  expect(revalidated.freshUntil).toBeGreaterThan(initialExpiry);
  expect(sentHeaders).toHaveLength(1);
  expect(sentHeaders[0]!.get("if-none-match")).toBe('"v1"');
  expect(sentHeaders[0]!.get("if-modified-since")).toBe(modified);

  const reused = await client.get(url);
  expect(text(reused)).toBe("cached-feed");
  expect(reused.cached).toBe(true);
  expect(reused.freshUntil).toBe(revalidated.freshUntil);
  expect(sentHeaders).toHaveLength(1);
});

test("an entry stored as fresh for longer than a week is revalidated", async () => {
  const store = redis();
  const url = "https://1.1.1.1/feed";
  let requests = 0;
  const client = new HttpClient(store, {
    intervalMs: { background: 0, interactive: 0 },
    transport: queuedTransport(
      [
        nativeResponse("feed", { headers: { etag: '"v1"' } }),
        nativeResponse("", { status: 304 }),
      ],
      () => requests++,
    ),
  });
  await client.get(url);
  for (const [key, value] of store.values) {
    if (!key.startsWith("http-cache-meta:")) continue;
    const meta: object = JSON.parse(value);
    const expiresAt = Date.now() + 365 * 86_400_000;
    store.values.set(key, JSON.stringify({ ...meta, expiresAt }));
  }

  expect(await text(await client.get(url))).toBe("feed");

  expect(requests).toBe(2);
});

test.each([200, 304])(
  "a %d that may not be stored still says how long it stays fresh",
  async (status) => {
    const store = redis();
    const responses = [
      nativeResponse("feed", { headers: { etag: '"v1"' } }),
      nativeResponse(status === 200 ? "feed" : "", {
        headers: { "cache-control": "no-store, max-age=3600" },
        status,
      }),
    ];
    const client = new HttpClient(store, {
      intervalMs: { background: 0, interactive: 0 },
      transport: queuedTransport(responses),
    });

    await client.get("https://1.1.1.1/feed");
    const response = await client.get("https://1.1.1.1/feed");

    expect(response.freshUntil).toBeGreaterThan(Date.now() + 3_590_000);
    expect(store.buffers.size).toBe(0);
  },
);

test("validators go only to the URL whose response they came from", async () => {
  const sent: [string, null | string][] = [];
  const targets = ["https://8.8.8.8/1", "https://8.8.8.8/2"];
  const client = new HttpClient(redis(), {
    intervalMs: { background: 0, interactive: 0 },
    transport: async (url, headers) => {
      const since = headers.get("if-modified-since");
      sent.push([url, since]);
      if (url === "https://1.1.1.1/latest")
        return nativeResponse("", {
          headers: { location: targets[0]! },
          status: 302,
          url,
        });
      return since === null
        ? nativeResponse(`issue ${url.at(-1)}`, {
            headers: { "last-modified": "Thu, 10 Dec 2026 00:00:00 GMT" },
            url,
          })
        : nativeResponse("", { status: 304, url });
    },
  });
  const url = "https://1.1.1.1/latest";

  expect(text(await client.get(url))).toBe("issue 1");
  expect(text(await client.get(url))).toBe("issue 1");
  targets.shift();
  expect(text(await client.get(url))).toBe("issue 2");

  expect(sent).toEqual([
    [url, null],
    ["https://8.8.8.8/1", null],
    [url, null],
    ["https://8.8.8.8/1", "Thu, 10 Dec 2026 00:00:00 GMT"],
    [url, null],
    ["https://8.8.8.8/2", null],
  ]);
});

test("a 304 reached through a permanent redirect reports the redirect", async () => {
  const client = new HttpClient(redis(), {
    intervalMs: { background: 0, interactive: 0 },
    transport: async (url, headers) => {
      if (url === "https://1.1.1.1/old")
        return nativeResponse("", {
          headers: { location: "https://8.8.8.8/new" },
          status: 301,
          url,
        });
      return headers.has("if-none-match")
        ? nativeResponse("", { status: 304, url })
        : nativeResponse("feed", { headers: { etag: '"v1"' }, url });
    },
  });

  await client.get("https://1.1.1.1/old");
  const again = await client.get("https://1.1.1.1/old");

  expect(again.cached).toBe(true);
  expect(again.redirectedPermanently).toBe(true);
  expect(again.url).toBe("https://8.8.8.8/new");
});

test("a 304 with nothing cached fails, stores nothing, and the next request is unconditional", async () => {
  const sentHeaders: Headers[] = [];
  const store = redis();
  const responses = [
    nativeResponse("", {
      headers: { "cache-control": "max-age=0", etag: '"v1"' },
      status: 304,
    }),
    nativeResponse("feed", { headers: { etag: '"v2"' } }),
  ];
  const client = new HttpClient(store, {
    intervalMs: shortIntervals,
    transport: async (_url, headers) => {
      sentHeaders.push(new Headers(headers));
      const response = responses.shift();
      if (!response) throw new Error("Unexpected HTTP request");
      return response;
    },
  });
  const url = "https://1.1.1.1/feed";

  await expect(client.get(url)).rejects.toBeInstanceOf(HttpPolicyError);

  const next = await client.get(url);
  expect(next.status).toBe(200);
  expect(text(next)).toBe("feed");
  expect(sentHeaders.map((headers) => headers.get("if-none-match"))).toEqual([
    null,
    null,
  ]);
});

test.each([
  [502, '"v1"'],
  [403, '"v1"'],
  [404, null],
  [410, null],
])(
  "after a %d the next request sends If-None-Match %p",
  async (status, etag) => {
    const sent: (null | string)[] = [];
    const responses = [
      nativeResponse("feed", { headers: { etag: '"v1"' } }),
      nativeResponse("error", { status }),
      nativeResponse("feed", { headers: { etag: '"v1"' } }),
    ];
    const client = new HttpClient(redis(), {
      intervalMs: { background: 0, interactive: 0 },
      transport: async (_url, headers) => {
        sent.push(headers.get("if-none-match"));
        return responses.shift()!;
      },
    });
    const options = { priority: "background" } as const;

    await client.get("https://1.1.1.1/feed", options);
    await client.get("https://1.1.1.1/feed", options);
    await client.get("https://1.1.1.1/feed", options);

    expect(sent).toEqual([null, '"v1"', etag]);
  },
);

test("a response's rate-limit headers block the host for later requests", async () => {
  const reset = Math.floor(Date.now() / 1_000) + 60;
  const client = new HttpClient(redis(), {
    transport: queuedTransport([
      nativeResponse("feed", {
        headers: {
          "x-ratelimit-remaining": "1",
          "x-ratelimit-reset": String(reset),
        },
      }),
    ]),
  });

  await client.get("https://1.1.1.1/feed");
  const error = await deferral(client.get("https://1.1.1.1/another"));

  expect(error.retryAt).toBe(reset * 1_000);
});

test.each([
  ["absent", {}],
  ["empty", { "retry-after": "" }],
])(
  "a 429 with Retry-After %s defers five minutes and blocks the host",
  async (_case, headers) => {
    let requests = 0;
    const store = redis();
    const client = new HttpClient(store, {
      transport: queuedTransport(
        [nativeResponse("rate limited", { headers, status: 429 })],
        () => requests++,
      ),
    });
    const before = Date.now();

    const error = await deferral(client.get("https://1.1.1.1/feed"));

    expect(error.retryAt).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(error.retryAt).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    expect(requests).toBe(1);
    expect(await blockedUntil(store, "1.1.1.1")).toBe(error.retryAt);
  },
);

test("rejects unsafe URL forms before transport", async () => {
  let requests = 0;
  const client = new HttpClient(redis(), {
    transport: async () => {
      requests++;
      return nativeResponse("unexpected");
    },
  });

  /* eslint-disable no-await-in-loop -- Each URL must be checked against the same transport counter. */
  for (const url of [
    "file:///tmp/feed",
    "https://user:secret@example.com/feed",
    "http://localhost./feed",
    "http://service.internal./feed",
    "http://intranet/feed",
    "http://127.0.0.1/feed",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/feed",
    "http://[2001:db8::1]/feed",
    "http://[3fff::1]/feed",
    "http://[fc00::1]/feed",
  ]) {
    await expect(client.get(url)).rejects.toBeInstanceOf(HttpPolicyError);
  }
  /* eslint-enable no-await-in-loop */
  expect(requests).toBe(0);
});

test("pins a validated DNS address while preserving Host and HTTPS SNI", async () => {
  let lookupHostname = "";
  const transport = createNativeHttpTransport({
    async dispatch(request) {
      expect(request.address).toBe("93.184.216.34");
      expect(request.family).toBe(4);
      expect(request.headers.get("host")).toBe("feeds.example.com:8443");
      expect(request.headers.get("accept-encoding")).toBe("gzip, br");
      expect(request.port).toBe(8443);
      expect(request.servername).toBe("feeds.example.com");
      return nativeResponse("feed", { url: request.url });
    },
    async lookup(hostname) {
      lookupHostname = hostname;
      return [{ address: "93.184.216.34", family: 4 }];
    },
  });
  const client = new HttpClient(redis(), { transport });

  expect(
    text(await client.get("https://feeds.example.com:8443/feed?q=1")),
  ).toBe("feed");
  expect(lookupHostname).toBe("feeds.example.com");
});

test("rejects empty, malformed, or mixed public/private DNS without retrying", async () => {
  /* eslint-disable no-await-in-loop -- Each DNS projection has isolated counters and dependencies. */
  for (const answers of [
    [],
    [{ address: "not-an-address", family: 4 as const }],
    [
      { address: "93.184.216.34", family: 4 as const },
      { address: "127.0.0.1", family: 4 as const },
    ],
  ]) {
    let lookups = 0;
    let dispatches = 0;
    const transport = createNativeHttpTransport({
      async dispatch() {
        dispatches++;
        return nativeResponse("unexpected");
      },
      async lookup() {
        lookups++;
        return answers;
      },
    });

    await expect(
      new HttpClient(redis(), { transport }).get("https://feeds.example.com"),
    ).rejects.toBeInstanceOf(HttpPolicyError);
    expect(lookups).toBe(1);
    expect(dispatches).toBe(0);
  }
  /* eslint-enable no-await-in-loop */
});

const twoAddresses = async () => [
  { address: "2606:2800:220:1::1", family: 6 as const },
  { address: "93.184.216.34", family: 4 as const },
];

test("an address that never connects gives way to the hostname's next one", async () => {
  const dispatched: [string, boolean][] = [];
  const transport = createNativeHttpTransport({
    async dispatch({ address, connectTimeoutMs, url }) {
      dispatched.push([address, connectTimeoutMs !== undefined]);
      if (dispatched.length === 1) throw new HttpUnreachableError("no route");
      return nativeResponse("feed", { url });
    },
    lookup: twoAddresses,
  });

  const response = await new HttpClient(redis(), { transport }).get(
    "https://feeds.example.com/feed",
    { priority: "background" },
  );

  expect(text(response)).toBe("feed");
  expect(dispatched).toEqual([
    ["2606:2800:220:1::1", true],
    ["93.184.216.34", false],
  ]);
});

test("a connection that failed after it opened is not sent to another address", async () => {
  let dispatches = 0;
  const transport = createNativeHttpTransport({
    async dispatch() {
      dispatches++;
      throw new Error("socket hang up");
    },
    lookup: twoAddresses,
  });

  await expect(
    new HttpClient(redis(), { transport }).get(
      "https://feeds.example.com/feed",
      { priority: "background" },
    ),
  ).rejects.toThrow("socket hang up");
  expect(dispatches).toBe(1);
});

const dispatchTo = async (port: number, connectTimeoutMs: number) =>
  dispatchNativeRequest({
    address: "127.0.0.1",
    body: undefined,
    connectTimeoutMs,
    family: 4,
    headers: new Headers(),
    path: "/",
    port,
    protocol: "http:",
    servername: undefined,
    signal: AbortSignal.timeout(5_000),
    url: `http://feeds.example.com:${port}/`,
  });

test("a refused connection counts as an unreachable address", async () => {
  const server = Bun.serve({ fetch: () => new Response(), port: 0 });
  const port = server.port!;
  await server.stop(true);

  await expect(dispatchTo(port, 1_000)).rejects.toBeInstanceOf(
    HttpUnreachableError,
  );
});

const rawServer = async (answer: string) => {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end(answer));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The server has no TCP address");
  return { port: address.port, server };
};

test("a 304 that claims a gzip body survives until it is closed", async () => {
  const { port, server } = await rawServer(
    'HTTP/1.1 304 Not Modified\r\netag: "v1"\r\ncontent-encoding: gzip\r\nconnection: close\r\n\r\n',
  );

  const response = await dispatchTo(port, 1_000);
  await Bun.sleep(100);
  expect(response.status).toBe(304);
  response.destroy();
  server.close();
});

test("a truncated gzip body still fails its reader, however late", async () => {
  const { port, server } = await rawServer(
    "HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
  );

  const response = await dispatchTo(port, 1_000);
  await Bun.sleep(100);
  await expect(Array.fromAsync(response.body)).rejects.toThrow();
  server.close();
});

test("the connect timeout spares a connected server that answers slowly", async () => {
  await using server = Bun.serve({
    async fetch() {
      await Bun.sleep(600);
      return new Response("feed");
    },
    port: 0,
  });

  for (let round = 0; round < 2; round++) {
    // eslint-disable-next-line no-await-in-loop -- The second request reuses the first one's connection.
    const response = await dispatchTo(server.port!, 200);
    // eslint-disable-next-line no-await-in-loop -- The second request reuses the first one's connection.
    expect(await Array.fromAsync(response.body, String)).toEqual(["feed"]);
  }
});

test("validates and pins every redirect target", async () => {
  const lookedUp: string[] = [];
  const dispatched: string[] = [];
  let destroyed = 0;
  const transport = createNativeHttpTransport({
    async dispatch(request) {
      dispatched.push(`${request.address}${request.path}`);
      return request.path === "/start"
        ? nativeResponse("redirect", {
            headers: { location: "https://cdn.example.net/feed" },
            onDestroy: () => destroyed++,
            status: 302,
            url: request.url,
          })
        : nativeResponse("feed", { url: request.url });
    },
    async lookup(hostname) {
      lookedUp.push(hostname);
      return [{ address: "93.184.216.34", family: 4 }];
    },
  });

  const response = await new HttpClient(redis(), { transport }).get(
    "https://feeds.example.com/start",
  );
  expect(text(response)).toBe("feed");
  expect(response.url).toBe("https://cdn.example.net/feed");
  expect(lookedUp).toEqual(["feeds.example.com", "cdn.example.net"]);
  expect(dispatched).toEqual(["93.184.216.34/start", "93.184.216.34/feed"]);
  expect(destroyed).toBe(1);
});

test("fails closed and destroys bodies for missing, malformed, and unsafe redirects", async () => {
  /* eslint-disable no-await-in-loop -- Each redirect case must verify its own body disposal. */
  for (const location of [undefined, "http://[", "http://127.0.0.1/feed"]) {
    let destroyed = 0;
    const transport = createNativeHttpTransport({
      async dispatch(request) {
        return nativeResponse("redirect", {
          headers: location === undefined ? {} : { location },
          onDestroy: () => destroyed++,
          status: 302,
          url: request.url,
        });
      },
      async lookup() {
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });

    await expect(
      new HttpClient(redis(), { transport }).get(
        "https://feeds.example.com/start",
      ),
    ).rejects.toBeInstanceOf(HttpPolicyError);
    expect(destroyed).toBe(1);
  }
  /* eslint-enable no-await-in-loop */
});

test("a response dropped before its body is read emits no unhandled stream error", async () => {
  const body = new PassThrough();
  const streamErrors: Error[] = [];
  body.on("error", (error) => streamErrors.push(error));
  const store = redis();
  const client = new HttpClient(
    {
      ...store,
      async send(command: string, args: string[]) {
        if (args.includes("http-blocked:1.1.1.1"))
          throw new Error("redis is down");
        return store.send(command, args);
      },
    },
    {
      transport: async (url) => ({
        body,
        destroy: (error) => void body.destroy(error),
        headers: new Headers({
          "ratelimit-remaining": "0",
          "ratelimit-reset": "60",
        }),
        status: 200,
        url,
      }),
    },
  );

  await expect(
    client.get("https://1.1.1.1/feed", { priority: "background" }),
  ).rejects.toThrow("redis is down");
  await Bun.sleep(0);

  expect(body.destroyed).toBe(true);
  expect(streamErrors).toEqual([]);
});

test("destroys discarded retry bodies", async () => {
  let destroyed = 0;
  const client = new HttpClient(redis(), {
    intervalMs: shortIntervals,
    transport: queuedTransport([
      nativeResponse("unavailable", {
        onDestroy: () => destroyed++,
        status: 503,
      }),
      nativeResponse("feed"),
    ]),
  });

  expect(text(await client.get("https://1.1.1.1/feed"))).toBe("feed");
  expect(destroyed).toBe(1);
});

test("enforces one deadline through the streamed body and cancels it", async () => {
  const body = new PassThrough();
  let destroyed = 0;
  const client = new HttpClient(redis(), {
    deadlineMs: 20,
    transport: async () => ({
      body,
      destroy() {
        destroyed++;
        body.destroy();
      },
      headers: new Headers(),
      status: 200,
      url: "https://1.1.1.1/feed",
    }),
  });

  await expect(client.get("https://1.1.1.1/feed")).rejects.toThrow("deadline");
  expect(destroyed).toBe(1);
});

test("accepts exactly 24 MiB and rejects one decoded byte over", async () => {
  const exact = Buffer.alloc(maximumFeedBodyBytes, 65);
  const exactClient = new HttpClient(redis(), {
    transport: queuedTransport([
      nativeResponse(exact, { headers: { "cache-control": "max-age=60" } }),
    ]),
  });
  const exactResponse = await exactClient.get("https://1.1.1.1/feed");
  expect(exactResponse.data.byteLength).toBe(maximumFeedBodyBytes);
  const cachedResponse = await exactClient.get("https://1.1.1.1/feed");
  expect(cachedResponse.cached).toBe(true);
  expect(cachedResponse.data.byteLength).toBe(maximumFeedBodyBytes);

  let destroyed = 0;
  const overClient = new HttpClient(redis(), {
    transport: queuedTransport([
      nativeResponse(Buffer.alloc(maximumFeedBodyBytes + 1), {
        onDestroy: () => destroyed++,
      }),
    ]),
  });
  await expect(overClient.get("https://1.1.1.1/over")).rejects.toThrow(
    "exceeds 24 MiB",
  );
  expect(destroyed).toBe(1);
}, 20_000);

test("honours Retry-After on a 503 instead of retrying it", async () => {
  let requests = 0;
  const store = redis();
  const client = new HttpClient(store, {
    transport: queuedTransport(
      [
        nativeResponse("overloaded", {
          headers: { "retry-after": "3600" },
          status: 503,
        }),
      ],
      () => requests++,
    ),
  });
  const before = Date.now();

  const error = await deferral(client.get("https://1.1.1.1/feed"));

  expect(error.retryAt).toBeGreaterThanOrEqual(before + 3_600_000);
  expect(requests).toBe(1);
  expect(await blockedUntil(store, "1.1.1.1")).toBe(error.retryAt);
});

test("spaces retries by the host interval instead of a fixed backoff", async () => {
  const log: string[] = [];
  const store = slotLoggingRedis(log);
  const client = new HttpClient(store, {
    intervalMs: shortIntervals,
    transport: queuedTransport(
      [
        nativeResponse("unavailable", { status: 503 }),
        nativeResponse("unavailable", { status: 503 }),
        nativeResponse("feed"),
      ],
      (url) => log.push(`send ${url}`),
    ),
  });

  expect(text(await client.get("https://1.1.1.1/feed"))).toBe("feed");
  expect(log).toEqual([
    "slot 1.1.1.1",
    "send https://1.1.1.1/feed",
    "slot 1.1.1.1",
    "send https://1.1.1.1/feed",
    "slot 1.1.1.1",
    "send https://1.1.1.1/feed",
  ]);
  for (const gap of gaps(store.slots.get("1.1.1.1"))) {
    expect(gap).toBeGreaterThanOrEqual(shortInterval);
  }
});

test("reserves the redirect target's slot, not just the original host's", async () => {
  const log: string[] = [];
  const store = slotLoggingRedis(log);
  const client = new HttpClient(store, {
    intervalMs: shortIntervals,
    transport: async (url) => {
      log.push(`send ${url}`);
      return url === "https://1.1.1.1/a"
        ? nativeResponse("redirect", {
            headers: { location: "https://8.8.8.8/real" },
            status: 302,
            url,
          })
        : nativeResponse("feed", { url });
    },
  });

  await client.get("https://1.1.1.1/a");
  await client.get("https://8.8.8.8/direct");

  expect(log).toEqual([
    "slot 1.1.1.1",
    "send https://1.1.1.1/a",
    "slot 8.8.8.8",
    "send https://8.8.8.8/real",
    "slot 8.8.8.8",
    "send https://8.8.8.8/direct",
  ]);
  for (const gap of gaps(store.slots.get("8.8.8.8"))) {
    expect(gap).toBeGreaterThanOrEqual(shortInterval);
  }
});

test("a background fetch follows a redirect within one host", async () => {
  const sent: string[] = [];
  const client = new HttpClient(redis(), {
    intervalMs: { background: 10_000, interactive: 20 },
    transport: async (url) => {
      sent.push(url);
      return url === "https://1.1.1.1/rss.xml"
        ? nativeResponse("redirect", {
            headers: { location: "/rss" },
            status: 302,
            url,
          })
        : nativeResponse("feed", { url });
    },
  });

  const response = await client.get("https://1.1.1.1/rss.xml", {
    priority: "background",
  });

  expect(text(response)).toBe("feed");
  expect(sent).toEqual(["https://1.1.1.1/rss.xml", "https://1.1.1.1/rss"]);
});

test("checks the redirect target against its own block", async () => {
  const store = redis();
  const deadline = new RequestDeadline(1_000);
  const retryAt = await new HttpRateLimiter(store).block(
    "8.8.8.8",
    Date.now() + 60_000,
    deadline,
  );
  deadline.dispose();
  const client = new HttpClient(store, {
    deadlineMs: 1_000,
    transport: async (url) =>
      nativeResponse("redirect", {
        headers: { location: "https://8.8.8.8/real" },
        status: 302,
        url,
      }),
  });

  const error = await deferral(client.get("https://1.1.1.1/a"));

  expect(error.retryAt).toBe(retryAt);
});

test("blocks the host that answered, not the one the chain started at", async () => {
  const store = redis();
  const client = new HttpClient(store, {
    intervalMs: shortIntervals,
    transport: async (url) =>
      url === "https://1.1.1.1/a"
        ? nativeResponse("redirect", {
            headers: { location: "https://8.8.8.8/real" },
            status: 302,
            url,
          })
        : nativeResponse("rate limited", {
            headers: { "retry-after": "600" },
            status: 429,
            url,
          }),
  });

  await expect(client.get("https://1.1.1.1/a")).rejects.toBeInstanceOf(
    HttpDeferredError,
  );
  expect(await blockedUntil(store, "8.8.8.8")).toBeDefined();
  expect(await blockedUntil(store, "1.1.1.1")).toBeUndefined();
});

test("post reserves the host, sends the body, and does not follow redirects", async () => {
  const sent: Array<{ body: string | undefined; url: string }> = [];
  const log: string[] = [];
  const store = slotLoggingRedis(log);
  const client = new HttpClient(store, {
    intervalMs: shortIntervals,
    transport: async (url, headers, _signal, body) => {
      sent.push({ body, url });
      log.push(`send ${url}`);
      expect(headers.get("content-type")).toBe(
        "application/x-www-form-urlencoded",
      );
      return nativeResponse("", {
        headers: { location: "https://8.8.8.8/elsewhere" },
        status: 302,
        url,
      });
    },
  });
  const form = new URLSearchParams({ "hub.mode": "subscribe" });

  const first = await client.post("https://hub.example/", form);
  const second = await client.post("https://hub.example/", form);

  expect(first.status).toBe(302);
  expect(second.status).toBe(302);
  expect(sent.map((request) => request.url)).toEqual([
    "https://hub.example/",
    "https://hub.example/",
  ]);
  expect(sent[0]?.body).toBe("hub.mode=subscribe");
  expect(log).toEqual([
    "slot hub.example",
    "send https://hub.example/",
    "slot hub.example",
    "send https://hub.example/",
  ]);
  for (const gap of gaps(store.slots.get("hub.example"))) {
    expect(gap).toBeGreaterThanOrEqual(shortInterval);
  }
});

test.each([
  ["a hostname with a private DNS answer", "https://hub.example/"],
  ["a private literal", "https://10.0.0.1/"],
])("post refuses %s before dispatch", async (_name, url) => {
  let dispatches = 0;
  const transport = createNativeHttpTransport({
    async dispatch() {
      dispatches++;
      return nativeResponse("", { status: 202 });
    },
    async lookup() {
      return [{ address: "192.168.1.10", family: 4 }];
    },
  });

  await expect(
    new HttpClient(redis(), { transport }).post(
      url,
      new URLSearchParams({ "hub.mode": "subscribe" }),
    ),
  ).rejects.toBeInstanceOf(HttpPolicyError);
  expect(dispatches).toBe(0);
});

test("post honours a hub's Retry-After instead of discarding it", async () => {
  const store = redis();
  const client = new HttpClient(store, {
    transport: async (url) =>
      nativeResponse("", {
        headers: { "retry-after": "600" },
        status: 503,
        url,
      }),
  });

  await expect(
    client.post("https://hub.example/", new URLSearchParams()),
  ).rejects.toBeInstanceOf(HttpDeferredError);
  expect(await blockedUntil(store, "hub.example")).toBeDefined();
});

test("seedCache answers the next get without a request", async () => {
  let requests = 0;
  const client = new HttpClient(redis(), {
    transport: queuedTransport([nativeResponse("from the origin")], () => {
      requests++;
    }),
  });
  const url = "https://1.1.1.1/feed";

  await client.seedCache(
    url,
    Buffer.from("<rss>pushed</rss>"),
    new Headers({
      "cache-control": "no-store",
      "content-type": "application/rss+xml",
      link: '<https://hub.example/>; rel="hub"',
      "set-cookie": "session=1",
    }),
    60_000,
  );
  const response = await client.get(url);

  expect(text(response)).toBe("<rss>pushed</rss>");
  expect(response.cached).toBe(true);
  expect(requests).toBe(0);
  expect(response.headers.get("content-type")).toBe("application/rss+xml");
  expect(response.headers.get("link")).toBe(
    '<https://hub.example/>; rel="hub"',
  );
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("cache-control")).toBeNull();
});

test("a seeded entry stops being fresh and is revalidated", async () => {
  const client = new HttpClient(redis(), {
    transport: queuedTransport([nativeResponse("from the origin")]),
  });
  const url = "https://1.1.1.1/feed";

  await client.seedCache(
    url,
    Buffer.from("<rss>pushed</rss>"),
    new Headers(),
    1,
  );
  await Bun.sleep(5);

  expect(text(await client.get(url))).toBe("from the origin");
});

test("seedCache refuses an unsafe url", async () => {
  const client = new HttpClient(redis(), {
    transport: queuedTransport([]),
  });

  await expect(
    client.seedCache(
      "file:///tmp/feed",
      Buffer.from("x"),
      new Headers(),
      1_000,
    ),
  ).rejects.toBeInstanceOf(HttpPolicyError);
});

test.each([
  ["before a fresh hit", "max-age=600", false],
  ["during a revalidation", "max-age=0", true],
])("a stored body lost %s is fetched again", async (_name, control, late) => {
  const store = redis();
  const conditional: boolean[] = [];
  const client = new HttpClient(
    {
      ...store,
      async getBuffer() {
        store.buffers.clear();
        return null;
      },
    },
    {
      intervalMs: { background: 0, interactive: 0 },
      transport: async (_url, headers) => {
        const validated = new Headers(headers).has("if-none-match");
        conditional.push(validated);
        return validated
          ? nativeResponse("", { status: 304 })
          : nativeResponse("feed", {
              headers: { "cache-control": control, etag: '"v1"' },
            });
      },
    },
  );
  const url = "https://1.1.1.1/feed";
  await client.get(url);

  expect(text(await client.get(url))).toBe("feed");
  expect(conditional).toEqual(late ? [false, true, false] : [false, false]);
});

test("a paced poll never loads the stored body, and a 304 never writes it again", async () => {
  const store = redis();
  let bodyReads = 0;
  let bodyWrites = 0;
  const responses = [
    nativeResponse("stored-feed", { headers: { etag: '"v1"' } }),
    nativeResponse("", { status: 304 }),
  ];
  const client = new HttpClient(
    {
      ...store,
      async getBuffer(key) {
        bodyReads++;
        return await store.getBuffer(key);
      },
      async set(key, value, ...options) {
        if (typeof value !== "string") bodyWrites++;
        return await store.set(key, value, ...options);
      },
    },
    {
      intervalMs: shortIntervals,
      transport: async () => {
        const response = responses.shift();
        if (!response) throw new Error("Unexpected HTTP request");
        return response;
      },
    },
  );
  const url = "https://1.1.1.1/feed";
  await client.get(url, { priority: "background" });
  expect(bodyWrites).toBe(1);

  await expect(
    client.get(url, { priority: "background" }),
  ).rejects.toBeInstanceOf(HttpDeferredError);
  expect(bodyReads).toBe(0);

  const [bodyKey] = [...store.buffers.keys()];
  const expiredAt = store.pttl(bodyKey!);
  await Bun.sleep(shortInterval + 20);
  const revalidated = await client.get(url, { priority: "background" });
  expect(text(revalidated)).toBe("stored-feed");
  expect(bodyReads).toBe(1);
  expect(bodyWrites).toBe(1);
  expect(store.pttl(bodyKey!)).toBeGreaterThan(expiredAt - shortInterval);
});
