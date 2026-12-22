import { Readable } from "node:stream";
import { expect, spyOn, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import { FeedParser } from "#features/feeds/feed-parser.ts";
import type { ArticleImporter } from "#features/feeds/article-import.ts";
import type { RedirectMap } from "#features/feeds/redirect-map.ts";
import type { SourcesDataService } from "#features/feeds/source-data-service.ts";
import type { WebSubSubscriber } from "#features/feeds/websub-subscriber.ts";
import { HttpClient } from "#platform/http/http-client.ts";
import { HttpDeferredError } from "#platform/http/http-deferred-error.ts";
import { createFakeHttpRedis } from "#platform/http/__tests__/fake-http-redis.ts";
import { strictFake } from "#shared/__tests__/strict-fake.ts";

const servingFeed = (text: string, url = "https://cdn.example/feed.xml") =>
  new HttpClient(createFakeHttpRedis(), {
    transport: async () => ({
      body: Readable.from([new TextEncoder().encode(text)]),
      destroy() {},
      headers: new Headers({ "content-type": "application/rss+xml" }),
      status: 200,
      url,
    }),
  });

const sameUrl = strictFake<RedirectMap>({ resolveUrl: async (url) => url });

test("a failed redirect-cache write still returns the redirected feed", async () => {
  const parser = new FeedParser(
    strictFake<ArticleImporter>({}),
    servingFeed(
      "<rss><channel><title>Moved</title><item><guid>a</guid><link>https://cdn.example/a</link></item></channel></rss>",
    ),
    strictFake<SourcesDataService>({}),
    strictFake<WebSubSubscriber>({}),
    strictFake<RedirectMap>({
      resolveUrl: async (url) => url,
      setRedirect: async () => {
        throw new Error("redis is down");
      },
    }),
  );
  using _ = spyOn(console, "error").mockImplementation(() => {});

  const preview = await parser.preview("https://publisher.example/feed.xml");

  expect(
    "articles" in preview ? preview.articles.map(({ guid }) => guid) : [],
  ).toEqual(["a"]);
});

test("metadataOnly discovers WebSub hubs without parsing feed items", async () => {
  const parser = new FeedParser(
    strictFake<ArticleImporter>({}),
    servingFeed(
      '<rss><channel><atom:link rel="hub" href="https://hub.example/"/><atom:link rel="self" href="https://cdn.example/feed.xml"/><broken',
    ),
    strictFake<SourcesDataService>({}),
    strictFake<WebSubSubscriber>({ wants: () => false }),
    sameUrl,
  );

  const result = await parser.parseUrl("https://cdn.example/feed.xml", {
    metadataOnly: true,
  });

  expect(result.websub).toEqual({
    hubUrl: "https://hub.example/",
    topicUrl: "https://cdn.example/feed.xml",
  });
  expect(result.feed.items).toEqual([]);
});

const rss =
  "<rss><channel><title>Feed</title><item><guid>a</guid><link>https://new.example/a</link></item></channel></rss>";

type Answer = { body?: string; location?: string; status: number };

function redirectingParser(
  answers: Record<string, Answer>,
  mapped: Record<string, string> = {},
  update: "conflict" | "updated" = "updated",
) {
  const map = new Map(Object.entries(mapped));
  const updates: [string, string][] = [];
  const failures: string[] = [];
  const gone: boolean[] = [];
  const parser = new FeedParser(
    strictFake<ArticleImporter>({ recordFetch: async () => 0 }),
    new HttpClient(createFakeHttpRedis(), {
      intervalMs: { background: 0, interactive: 0 },
      transport: async (url) => {
        const answer = answers[url]!;
        return {
          body: Readable.from([new TextEncoder().encode(answer.body ?? "")]),
          destroy() {},
          headers: new Headers(
            answer.location === undefined ? {} : { location: answer.location },
          ),
          status: answer.status,
          url,
        };
      },
    }),
    strictFake<SourcesDataService>({
      failSource: async (_id, reason, isGone) => {
        failures.push(reason ?? "");
        gone.push(isGone ?? false);
      },
      updateSourceUrl: async (from, to) => {
        updates.push([from, to]);
        return update;
      },
    }),
    strictFake<WebSubSubscriber>({ wants: () => false }),
    strictFake<RedirectMap>({
      removeRedirect: async (url) => {
        map.delete(url);
      },
      resolveUrl: async (url) => map.get(url) ?? url,
      setRedirect: async (from, to) => {
        map.set(from, to);
      },
    }),
  );
  return { failures, gone, map, parser, updates };
}

const oldUrl = "https://old.example/feed";
const newUrl = "https://new.example/feed";
const movedTo = (location: string, status = 301): Answer => ({
  location,
  status,
});

test("a permanent redirect moves the source once its target parses as a feed", async () => {
  const { parser, updates } = redirectingParser({
    [newUrl]: { body: rss, status: 200 },
    [oldUrl]: movedTo(newUrl),
  });

  await parser.parseSource({ id: 1, url: oldUrl });

  expect(updates).toEqual([[oldUrl, newUrl]]);
});

test("a permanent redirect to a page that is no feed leaves the source's URL alone", async () => {
  using _ = spyOn(console, "error").mockImplementation(() => {});
  const { failures, map, parser, updates } = redirectingParser({
    [newUrl]: { body: "<html><p>Parked</p></html>", status: 200 },
    [oldUrl]: movedTo(newUrl),
  });

  await parser.parseSource({ id: 1, url: oldUrl });

  expect(failures).toHaveLength(1);
  expect(updates).toEqual([]);
  expect(map.size).toBe(0);
});

test("a source whose new URL another source holds skips the redirect from then on", async () => {
  const { map, parser } = redirectingParser(
    {
      [newUrl]: { body: rss, status: 200 },
      [oldUrl]: movedTo(newUrl),
    },
    {},
    "conflict",
  );

  await parser.parseSource({ id: 1, url: oldUrl });

  expect([...map]).toEqual([[oldUrl, newUrl]]);
});

test("a permanent hop behind a temporary redirect does not move the source", async () => {
  const middle = "https://middle.example/feed";
  const { map, parser, updates } = redirectingParser(
    {
      [middle]: movedTo(newUrl),
      [newUrl]: { body: rss, status: 200 },
    },
    { [oldUrl]: middle },
  );

  await parser.parseSource({ id: 1, url: oldUrl });

  expect(updates).toEqual([[middle, newUrl]]);
  expect(map.get(oldUrl)).toBe(newUrl);
});

test.each<[string, Answer]>([
  ["an error", { status: 403 }],
  ["a page that is no feed", { body: "<html></html>", status: 200 }],
])(
  "a remembered redirect whose target answers with %s is dropped",
  async (_case, answer) => {
    using _ = spyOn(console, "error").mockImplementation(() => {});
    const { failures, map, parser } = redirectingParser(
      { [newUrl]: answer },
      { [oldUrl]: newUrl },
    );

    await parser.parseSource({ id: 1, url: oldUrl });

    expect(failures).toHaveLength(1);
    expect(map.size).toBe(0);
  },
);

test.each<[string, number, Record<string, string>, boolean]>([
  ["a 410 from the source's own URL", 410, {}, true],
  ["a 404", 404, {}, false],
  ["a 410 from a remembered redirect", 410, { [oldUrl]: newUrl }, false],
])(
  "%s (%d) with redirects %p is gone: %p",
  async (_case, status, mapped, expected) => {
    using _ = spyOn(console, "error").mockImplementation(() => {});
    const { gone, parser } = redirectingParser(
      { [newUrl]: { status }, [oldUrl]: { status } },
      mapped,
    );

    await parser.parseSource({ id: 1, url: oldUrl });

    expect(gone).toEqual([expected]);
  },
);

test("a refusal with Retry-After: 0 still waits out the poll floor", async () => {
  const postponed: [number, number][] = [];
  const parser = new FeedParser(
    strictFake<ArticleImporter>({}),
    new HttpClient(createFakeHttpRedis(), {
      transport: async (url) => ({
        body: Readable.from([""]),
        destroy() {},
        headers: new Headers({ "retry-after": "0" }),
        status: 429,
        url,
      }),
    }),
    strictFake<SourcesDataService>({
      postponeSource: async (id, until) => {
        postponed.push([id, until]);
      },
    }),
    strictFake<WebSubSubscriber>({ wants: () => false }),
    sameUrl,
  );
  const before = Date.now();

  const error = await parser
    .parseSource({ id: 1, url: oldUrl })
    .catch((caught: unknown) => caught);

  if (!(error instanceof HttpDeferredError)) throw error;
  expect(error.retryAt).toBeGreaterThanOrEqual(before + 5 * 60_000);
  expect(postponed).toEqual([[1, error.retryAt]]);
});

test("a failed write is recorded by its cause, not by the query it carried", async () => {
  const reasons: string[] = [];
  using _ = spyOn(console, "error").mockImplementation(() => {});
  const parser = new FeedParser(
    strictFake<ArticleImporter>({
      recordFetch: async () => {
        throw new DrizzleQueryError(
          "insert into articles",
          ["x".repeat(1_000_000)],
          new Error("deadlock detected"),
        );
      },
    }),
    servingFeed(rss),
    strictFake<SourcesDataService>({
      failSource: async (_id, reason) => {
        reasons.push(reason ?? "");
      },
    }),
    strictFake<WebSubSubscriber>({ wants: () => false }),
    strictFake<RedirectMap>({
      resolveUrl: async (url) => url,
      setRedirect: async () => {},
    }),
  );

  await parser.parseSource({ id: 1, url: oldUrl });

  expect(reasons).toEqual(["deadlock detected"]);
});
