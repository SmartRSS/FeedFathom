import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  discoverWebSub,
  type HubPoster,
  requestHubSubscription,
  verifyHubSignature,
} from "#features/feeds/websub.ts";
import { parseJsonFeed } from "#features/feeds/json-feed-parser.ts";

function recordingPoster(
  respond: (url: string, body: URLSearchParams) => Promise<{ status: number }>,
) {
  const calls: Array<{ body: URLSearchParams; url: string }> = [];
  const poster: HubPoster = {
    async post(url, body) {
      calls.push({ body, url });
      return respond(url, body);
    },
  };
  return { calls, poster };
}

describe("discoverWebSub", () => {
  test("prefers the HTTP Link header over the feed body", () => {
    const headers = new Headers({
      link: '<https://hub.example/>; rel="hub", <https://feed.example/atom.xml>; rel="self"',
    });
    expect(
      discoverWebSub(headers, "", "https://feed.example/atom.xml"),
    ).toEqual({
      hubUrl: "https://hub.example/",
      topicUrl: "https://feed.example/atom.xml",
    });
  });

  test.each([
    [
      "a comma inside a URL",
      '<https://feed.example/a,b.xml>; rel="self", <https://hub.example/?x=1,2>; rel=hub',
      "https://hub.example/?x=1,2",
      "https://feed.example/a,b.xml",
    ],
    [
      "several relations on one link",
      '<https://feed.example/>; title="A, B"; rel="alternate self", <https://hub.example/>; rel="hub"',
      "https://hub.example/",
      "https://feed.example/",
    ],
    [
      "a rel and an angle bracket inside a title",
      '<https://e.com/>; title="use rel=hub, a < b"; rel="alternate self", <https://hub.example/>; rel="hub"',
      "https://hub.example/",
      "https://e.com/",
    ],
  ])("reads a Link header with %s", (_name, link, hubUrl, topicUrl) => {
    expect(
      discoverWebSub(new Headers({ link }), "", "https://feed.example/x"),
    ).toEqual({ hubUrl, topicUrl });
  });

  test("falls back to an atom:link-namespaced RSS body", () => {
    const rss = `<?xml version="1.0"?><rss xmlns:atom="http://www.w3.org/2005/Atom"><channel><atom:link rel="hub" href="https://pubsubhubbub.appspot.com/"/><atom:link rel="self" href="https://example.com/feed"/></channel></rss>`;
    expect(
      discoverWebSub(new Headers(), rss, "https://example.com/feed"),
    ).toEqual({
      hubUrl: "https://pubsubhubbub.appspot.com/",
      topicUrl: "https://example.com/feed",
    });
  });

  test("falls back to a plain Atom feed body", () => {
    const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><link rel="hub" href="https://hub.example/"/><link rel="self" href="https://example.com/atom.xml"/></feed>`;
    expect(
      discoverWebSub(new Headers(), atom, "https://example.com/atom.xml"),
    ).toEqual({
      hubUrl: "https://hub.example/",
      topicUrl: "https://example.com/atom.xml",
    });
  });

  test("falls back to the feed's own URL when no self link is present", () => {
    const atom = `<link rel="hub" href="https://hub.example/"/>`;
    expect(
      discoverWebSub(new Headers(), atom, "https://example.com/feed"),
    ).toEqual({
      hubUrl: "https://hub.example/",
      topicUrl: "https://example.com/feed",
    });
  });

  test("returns undefined when no hub is advertised", () => {
    expect(
      discoverWebSub(new Headers(), "<rss></rss>", "https://example.com/feed"),
    ).toBeUndefined();
  });

  test("rejects a hub URL that resolves to a private address", () => {
    const body = `<link rel="hub" href="http://127.0.0.1:6379/"/><link rel="self" href="https://example.com/feed"/>`;
    expect(
      discoverWebSub(new Headers(), body, "https://example.com/feed"),
    ).toBeUndefined();
  });

  test("rejects a topic URL that resolves to a private address", () => {
    const body = `<link rel="hub" href="https://hub.example/"/><link rel="self" href="http://169.254.169.254/"/>`;
    expect(
      discoverWebSub(new Headers(), body, "https://example.com/feed"),
    ).toBeUndefined();
  });

  test("falls back to a JSON Feed's own hubs array", () => {
    const body = JSON.stringify({
      hubs: [{ type: "WebSub", url: "https://hub.example/" }],
      items: [],
      title: "Feed",
    });
    expect(
      discoverWebSub(
        new Headers(),
        body,
        "https://example.com/feed.json",
        parseJsonFeed(body).websubHubUrl,
      ),
    ).toEqual({
      hubUrl: "https://hub.example/",
      topicUrl: "https://example.com/feed.json",
    });
  });

  test("ignores JSON Feed hubs of a different type", () => {
    const body = JSON.stringify({
      hubs: [{ type: "rssCloud", url: "https://hub.example/" }],
      items: [],
    });
    expect(parseJsonFeed(body).websubHubUrl).toBeUndefined();
  });

  test("ignores JSON Feed hubs when any entry is malformed", () => {
    const body = JSON.stringify({
      hubs: [{ type: "WebSub", url: "https://hub.example/" }, { type: 1 }],
      items: [],
    });
    expect(parseJsonFeed(body).websubHubUrl).toBeUndefined();
  });
});

describe("verifyHubSignature", () => {
  const secret = "s3cr3t";
  const body = Buffer.from("hello world");

  test("accepts a valid sha256 signature", () => {
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(verifyHubSignature(secret, signature, body)).toBe(true);
  });

  test("accepts a valid sha1 signature (the original spec's minimum)", () => {
    const signature = `sha1=${createHmac("sha1", secret).update(body).digest("hex")}`;
    expect(verifyHubSignature(secret, signature, body)).toBe(true);
  });

  test.each([
    ["a tampered signature", "sha256=deadbeef"],
    [
      "the right shape signed with the wrong secret",
      `sha256=${createHmac("sha256", "wrong").update(body).digest("hex")}`,
    ],
    ["a missing header", null],
    [
      "an unsupported algorithm",
      `md5=${createHmac("sha256", secret).update(body).digest("hex")}`,
    ],
  ])("rejects %s", (_case, signature) => {
    expect(verifyHubSignature(secret, signature, body)).toBe(false);
  });
});

describe("requestHubSubscription", () => {
  test("blocks a hub URL that resolves to a private address before any network call", async () => {
    const { calls, poster } = recordingPoster(async () => ({ status: 202 }));
    const result = await requestHubSubscription({
      callbackToken: "token",
      hubPoster: poster,
      hubUrl: "http://169.254.169.254/",
      publicOrigin: new URL("https://us.example"),
      secret: "x",
      topicUrl: "https://example.com/feed",
    });
    expect(result).toEqual({
      error: "Hub URL is not a public http or https URL",
      ok: false,
      refused: true,
    });
    expect(calls).toHaveLength(0);
  });

  test("posts the expected form fields and treats a 2xx as accepted", async () => {
    const { calls, poster } = recordingPoster(async () => ({ status: 202 }));
    const result = await requestHubSubscription({
      callbackToken: "token",
      hubPoster: poster,
      hubUrl: "https://hub.example/",
      publicOrigin: new URL("https://us.example"),
      secret: "s3cr3t",
      topicUrl: "https://example.com/feed",
    });
    expect(result).toEqual({ ok: true });
    expect(calls[0]?.url).toBe("https://hub.example/");
    const body = calls[0]?.body;
    expect(body?.get("hub.mode")).toBe("subscribe");
    expect(body?.get("hub.topic")).toBe("https://example.com/feed");
    expect(body?.get("hub.callback")).toBe(
      "https://us.example/api/websub/callback/token",
    );
    expect(body?.get("hub.secret")).toBe("s3cr3t");
    expect(body?.get("hub.verify")).toBe("async");
  });

  test.each([
    [302, true],
    [400, true],
    [404, true],
    [429, false],
    [500, false],
    [503, false],
  ])("a hub's %d is a failure, refused: %p", async (status, refused) => {
    const { poster } = recordingPoster(async () => ({ status }));
    const result = await requestHubSubscription({
      callbackToken: "token",
      hubPoster: poster,
      hubUrl: "https://hub.example/",
      publicOrigin: new URL("https://us.example"),
      secret: "x",
      topicUrl: "https://example.com/feed",
    });
    expect(result).toEqual({
      error: `Hub responded with ${status}`,
      ok: false,
      refused,
    });
  });

  test("treats a network error as failure instead of throwing", async () => {
    const { poster } = recordingPoster(async () => {
      throw new Error("boom");
    });
    const result = await requestHubSubscription({
      callbackToken: "token",
      hubPoster: poster,
      hubUrl: "https://hub.example/",
      publicOrigin: new URL("https://us.example"),
      secret: "x",
      topicUrl: "https://example.com/feed",
    });
    expect(result).toEqual({ error: "boom", ok: false, refused: false });
  });
});
