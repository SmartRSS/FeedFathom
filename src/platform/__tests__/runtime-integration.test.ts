import { afterAll, expect, spyOn, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
import { requireDisposableRedisUrl } from "#platform/__tests__/disposable-redis-url.ts";

const upstream = new URL(requireDisposableRedisUrl());
let muted = false;
let heldConnections = 0;
const links = new Set<[Socket, Socket]>();
const proxy = createServer((client) => {
  client.on("error", () => {});
  if (muted) {
    heldConnections++;
    return;
  }
  const server = connect(Number(upstream.port || 6379), upstream.hostname);
  server.on("error", () => {});
  client.pipe(server).pipe(client);
  const link: [Socket, Socket] = [client, server];
  links.add(link);
  client.on("close", () => links.delete(link));
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const address = proxy.address();
if (address === null || typeof address === "string") {
  throw new Error("The proxy has no TCP address");
}
const proxied = new URL(upstream);
proxied.hostname = "127.0.0.1";
proxied.port = String(address.port);
process.env["REDIS_URL"] = proxied.href;
process.env["REDIS_CONNECT_TIMEOUT_MS"] = "500";
process.env["REDIS_QUIT_TIMEOUT_MS"] = "500";
process.env["DATABASE_URL"] ??= "postgresql://localhost/feedfathom_test";

const { bullmqRedis, close, fetcher, redis } =
  await import("#platform/runtime.ts");

afterAll(() => {
  void close();
  proxy.close();
});

const pong = async (attemptsLeft = 40): Promise<string> =>
  await redis.ping().catch(async (error: unknown) => {
    if (attemptsLeft === 0) throw error;
    await Bun.sleep(100);
    return await pong(attemptsLeft - 1);
  });

const waitFor = async (condition: () => boolean) => {
  for (let wait = 0; !condition(); wait++) {
    if (wait === 200) throw new Error("Timed out waiting");
    // eslint-disable-next-line no-await-in-loop -- Polls until the condition holds.
    await Bun.sleep(50);
  }
};

test("the Bun client reconnects after a connect attempt times out", async () => {
  const [bunLink] = links;
  if (!bunLink) throw new Error("The Bun client never connected");
  muted = true;
  const held = heldConnections;
  bunLink[0].destroy();
  await waitFor(() => heldConnections > held);
  muted = false;

  expect(await pong()).toBe("PONG");
}, 10_000);

test("close() gives up on a Redis that stopped answering", async () => {
  await bullmqRedis.ping();
  muted = true;
  for (const [client, server] of links) {
    client.unpipe(server);
    server.unpipe(client);
  }

  const started = performance.now();
  await close();
  expect(performance.now() - started).toBeLessThan(2_000);
}, 10_000);

test("a provider that never answers is given up on", async () => {
  const shortly = AbortSignal.timeout.bind(AbortSignal, 200);
  using timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
    shortly(),
  );
  muted = true;
  const held = heldConnections;

  await expect(
    fetcher(`http://127.0.0.1:${proxied.port}/`, { method: "POST" }),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  expect(heldConnections).toBeGreaterThan(held);
  expect(timeout.mock.calls).toEqual([[15_000]]);
});
