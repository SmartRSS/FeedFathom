import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { Readable } from "node:stream";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";
import { ArticlesDataService } from "#features/feeds/article-data-service.ts";
import { ArticleImporter } from "#features/feeds/article-import.ts";
import { FeedParser } from "#features/feeds/feed-parser.ts";
import {
  lastSeenBumpThrottleHours,
  RetentionService,
} from "#features/feeds/retention.ts";
import { SourcesDataService } from "#features/feeds/source-data-service.ts";
import { UserSourcesDataService } from "#features/feeds/user-source-data-service.ts";
import * as schema from "#platform/db/schema.ts";
import { createFakeHttpRedis } from "#platform/http/__tests__/fake-http-redis.ts";
import { HttpClient } from "#platform/http/http-client.ts";
import { RedirectMap } from "#features/feeds/redirect-map.ts";
import { resetDisposableDatabase } from "../../../__tests__/reset-disposable-database.ts";

const feedUrl = "https://1.1.1.1/feed";

const databaseUrl = requireDisposableDatabaseUrl();
const client = new SQL(databaseUrl);
const articleWrites: string[] = [];
const drizzleConnection = drizzle(new SQL(databaseUrl), {
  logger: {
    logQuery(query) {
      if (/(?:insert into|update) "articles"/iu.test(query))
        articleWrites.push(query);
    },
  },
  schema,
});
const articlesDataService = new ArticlesDataService(drizzleConnection);
const sourcesDataService = new SourcesDataService(drizzleConnection);
const userSourcesDataService = new UserSourcesDataService(
  drizzleConnection,
  sourcesDataService,
);

let recounts = 0;
let published: [number, number][] = [];
let sourceId = 0;

afterAll(async () => {
  await drizzleConnection.$client.close();
  await client.close();
});

beforeEach(async () => {
  recounts = 0;
  published = [];
  articleWrites.length = 0;
  await resetDisposableDatabase();
  const [source] = await client<{ id: number }[]>`
    INSERT INTO sources (url, home_url, kind, last_success, not_before)
    VALUES (${feedUrl}, 'https://1.1.1.1', 'feed', NOW(), NOW())
    RETURNING id`;
  sourceId = source!.id;
});

const pubDate = new Date().toUTCString();

function rss(items: { content: string; guid: string }[]) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Feed</title><link>https://1.1.1.1/</link>
${items
  .map(
    (item) => `<item><guid>${item.guid}</guid><title>${item.guid}</title>
<link>https://1.1.1.1/${item.guid}</link><description>${item.content}</description>
<pubDate>${pubDate}</pubDate></item>`,
  )
  .join("\n")}
</channel></rss>`;
}

async function parse(
  body: string,
  source: {
    id: number;
    lastBodyHash?: null | string;
    url: string;
    websubStatus?: "failed" | "none" | "pending" | "verified";
  } = {
    id: sourceId,
    url: feedUrl,
  },
  options: {
    headers?: Record<string, string>;
    subscribe?: () => Promise<void>;
    wants?: (
      status: "failed" | "none" | "pending" | "verified" | undefined,
    ) => boolean;
  } = {},
) {
  const redirectRedis = {
    del: async () => 0,
    get: async () => null,
    mget: async () => [],
    scan: async (): Promise<[string, string[]]> => ["0", []],
    set: async () => "OK",
  };
  const parser = new FeedParser(
    new ArticleImporter(
      articlesDataService,
      {
        recomputeUnreadCounts: async (sourceIds, userId) => {
          recounts++;
          await userSourcesDataService.recomputeUnreadCounts(sourceIds, userId);
        },
      },
      {
        publish: (id, count) => {
          published.push([id, count]);
        },
      },
      sourcesDataService,
    ),
    new HttpClient(createFakeHttpRedis(), {
      transport: async () => ({
        body: Readable.from([body]),
        destroy() {},
        headers: new Headers({
          "content-type": "application/rss+xml",
          ...options.headers,
        }),
        status: 200,
        url: feedUrl,
      }),
    }),
    sourcesDataService,
    {
      subscribe: options.subscribe ?? (async () => {}),
      wants: options.wants ?? (() => false),
    },
    new RedirectMap(redirectRedis),
  );
  await parser.parseSource(source);
}

async function subscribe(email: string, createdAt = client`NOW()`) {
  const [user] = await client<{ id: number }[]>`
    INSERT INTO users (email, name, password)
    VALUES (${email}, ${email}, 'x') RETURNING id`;
  await client`
    INSERT INTO user_sources (user_id, source_id, name, created_at)
    VALUES (${user!.id}, ${sourceId}, 'sub', ${createdAt})`;
  return user!.id;
}

async function rowVersions() {
  const rows = await client<{ guid: string; xmin: string }[]>`
    SELECT guid, xmin::text AS xmin FROM articles ORDER BY guid`;
  return Object.fromEntries(rows.map((row) => [row.guid, row.xmin]));
}

async function unreadCount(userId: number) {
  const [row] = await client<{ unread_count: number }[]>`
    SELECT unread_count FROM user_sources WHERE user_id = ${userId}`;
  return row!.unread_count;
}

const items = [
  { content: "first body", guid: "one" },
  { content: "second body", guid: "two" },
  { content: "third body", guid: "three" },
];

test("a second parse of an unchanged feed writes no article row and skips the recount", async () => {
  const userId = await subscribe(
    "reader@example.test",
    client`NOW() - INTERVAL '60 days'`,
  );
  await parse(rss(items));
  expect(recounts).toBe(1);
  expect(await unreadCount(userId)).toBe(3);
  const before = await rowVersions();

  await parse(rss(items), await storedSource(), {
    headers: { link: '<https://hub.example/>; rel="hub"' },
    wants: () => true,
  });

  expect(await rowVersions()).toEqual(before);
  expect(recounts).toBe(1);
  expect(await unreadCount(userId)).toBe(3);
  expect(published).toEqual([[sourceId, 3]]);
});

test("a poll that repeats an import cut off before its recount fixes the badge", async () => {
  const userId = await subscribe(
    "reader@example.test",
    client`NOW() - INTERVAL '60 days'`,
  );
  await parse(rss(items));
  await client`UPDATE user_sources SET unread_count = 0`;
  await client`UPDATE sources SET last_body_hash = NULL`;

  await parse(rss(items), await storedSource());

  expect(await unreadCount(userId)).toBe(3);
});

test("an edited article is still rewritten and the badge recounted", async () => {
  const userId = await subscribe(
    "reader@example.test",
    client`NOW() - INTERVAL '60 days'`,
  );
  await parse(rss(items));
  await client`
    INSERT INTO user_articles (user_id, source_id, guid, read_at)
    VALUES (${userId}, ${sourceId}, 'two', NOW())`;
  await userSourcesDataService.recomputeUnreadCounts([sourceId], userId);
  expect(await unreadCount(userId)).toBe(2);
  const before = await rowVersions();

  await parse(
    rss(
      items.map((item) =>
        item.guid === "two" ? { ...item, content: "edited body" } : item,
      ),
    ),
  );

  const after = await rowVersions();
  expect(after["two"]).not.toBe(before["two"]);
  expect(after["one"]).toBe(before["one"]);
  expect(after["three"]).toBe(before["three"]);
  expect(recounts).toBe(2);
  expect(await unreadCount(userId)).toBe(3);
});

test("a subscription created between parses of an unchanged feed sees its current articles", async () => {
  await subscribe("early@example.test", client`NOW() - INTERVAL '60 days'`);
  await parse(rss(items));
  expect(recounts).toBe(1);

  const lateUserId = await subscribe("late@example.test");
  await parse(rss(items));

  expect(recounts).toBe(2);
  expect(await unreadCount(lateUserId)).toBe(3);
  const listed = await articlesDataService.getUserArticlesForSources(
    [sourceId],
    lateUserId,
  );
  expect(listed.map((article) => article.title).toSorted()).toEqual([
    "one",
    "three",
    "two",
  ]);
});

test("a fetch after a subscription shows its articles even when the worker clock reads the subscription's millisecond", async () => {
  const workerClock = new Date(Date.now() - 1000);
  const userId = await subscribe(
    "late@example.test",
    client`${workerClock}::timestamptz + INTERVAL '500 microseconds'`,
  );

  setSystemTime(workerClock);
  try {
    await parse(rss(items));
  } finally {
    setSystemTime();
  }

  expect(await unreadCount(userId)).toBe(3);
});

async function storedSource() {
  const source = await sourcesDataService.findSourceById(sourceId);
  if (!source) throw new Error("Source row is missing");
  return source;
}

async function lastSuccess() {
  const [row] = await client<{ last_success: Date }[]>`
    SELECT last_success FROM sources WHERE id = ${sourceId}`;
  return row!.last_success;
}

async function elapse(minutes: number) {
  const step = client`${minutes} * INTERVAL '1 minute'`;
  await client`UPDATE articles SET last_seen_in_feed_at = last_seen_in_feed_at - ${step}`;
  await client`UPDATE user_sources SET created_at = created_at - ${step}`;
  await client`
    UPDATE sources SET last_success = last_success - ${step},
                       not_before = not_before - ${step},
                       last_attempt = last_attempt - ${step}`;
}

test("a poll that fetches the stored body again writes no article until a subscriber or the throttle needs it", async () => {
  await subscribe("early@example.test", client`NOW() - INTERVAL '60 days'`);
  await parse(rss(items));
  expect(articleWrites).toHaveLength(1);

  await elapse(5);
  const polledAt = await lastSuccess();
  articleWrites.length = 0;
  await parse(rss(items), await storedSource());
  expect(articleWrites).toEqual([]);
  expect((await lastSuccess()).getTime()).toBeGreaterThan(polledAt.getTime());

  await subscribe("late@example.test");
  await parse(rss(items), await storedSource());
  expect(articleWrites).toHaveLength(1);

  await elapse(lastSeenBumpThrottleHours * 60 + 1);
  articleWrites.length = 0;
  await parse(rss(items), await storedSource());
  expect(articleWrites).toHaveLength(1);
});

const wantsWebSub = (
  status: "failed" | "none" | "pending" | "verified" | undefined,
) => status === undefined || status === "none" || status === "pending";

test("an unchanged feed with websubStatus none still skips reparsing unless Link advertises a hub", async () => {
  await subscribe("early@example.test", client`NOW() - INTERVAL '60 days'`);
  let subscribed = 0;

  await parse(rss(items), await storedSource(), {
    subscribe: async () => {
      subscribed++;
    },
    wants: wantsWebSub,
  });
  expect(articleWrites).toHaveLength(1);
  expect(subscribed).toBe(0);

  await elapse(5);
  articleWrites.length = 0;
  await parse(rss(items), await storedSource(), {
    subscribe: async () => {
      subscribed++;
    },
    wants: wantsWebSub,
  });
  expect(articleWrites).toEqual([]);
  expect(subscribed).toBe(0);

  await parse(rss(items), await storedSource(), {
    headers: { link: '<https://hub.example/>; rel="hub"' },
    subscribe: async () => {
      subscribed++;
    },
    wants: wantsWebSub,
  });
  expect(subscribed).toBe(1);
});

test("the throttle never lets the cull take an article that is still in the feed", async () => {
  const userId = await subscribe(
    "reader@example.test",
    client`NOW() - INTERVAL '60 days'`,
  );
  const present = { content: "present body", guid: "present" };
  const dropped = { content: "dropped body", guid: "dropped" };
  await client`
    INSERT INTO user_articles (user_id, source_id, guid, deleted_at)
    VALUES (${userId}, ${sourceId}, 'present', NOW()),
           (${userId}, ${sourceId}, 'dropped', NOW())`;
  const guids = async () =>
    (await client<{ guid: string }[]>`SELECT guid FROM articles`)
      .map((row) => row.guid)
      .toSorted();

  await parse(rss([present, dropped]));
  await elapse(45);
  await parse(rss([present, dropped]));

  for (let step = 1; step <= 34; step++) {
    // eslint-disable-next-line no-await-in-loop -- Each step reads the last.
    await elapse(45);
    // eslint-disable-next-line no-await-in-loop -- Each step reads the last.
    await parse(rss([present]));
    // eslint-disable-next-line no-await-in-loop -- Each step reads the last.
    await new RetentionService(drizzleConnection, userSourcesDataService, {
      ARTICLE_STALE_AFTER_DAYS: 365,
      USER_DORMANT_AFTER_DAYS: 365,
      USER_EXPIRY_DAYS: 730,
    }).prune();
    // eslint-disable-next-line no-await-in-loop -- Each step reads the last.
    const remaining = await guids();
    expect(remaining).toContain("present");
    if (step <= 30) expect(remaining).toContain("dropped");
  }

  expect(await guids()).toEqual(["present"]);
});

test("enclosures are stored as a JSON array and read back as one", async () => {
  await parse(
    rss([{ content: "Notes", guid: "episode" }]).replace(
      "</item>",
      '<enclosure url="https://1.1.1.1/episode.mp3" type="audio/mpeg" length="1"/></item>',
    ),
  );
  const [row] = await client<{ id: number; kind: string }[]>`
    SELECT id, jsonb_typeof(enclosures) AS kind FROM articles`;
  expect(row?.kind).toBe("array");
  const userId = await subscribe(
    "enclosures@example.com",
    client`NOW() - INTERVAL '1 day'`,
  );
  const article = await articlesDataService.getUserArticle(row!.id, userId);
  expect(article?.enclosures).toEqual([
    {
      medium: "audio",
      mimeType: "audio/mpeg",
      thumbnail: null,
      title: null,
      url: "https://1.1.1.1/episode.mp3",
    },
  ]);
});

test("a new article is stored without writing the unchanged ones", async () => {
  await subscribe("reader@example.test", client`NOW() - INTERVAL '60 days'`);
  await parse(rss(items));
  const before = await rowVersions();

  await parse(rss([{ content: "fourth body", guid: "four" }, ...items]));

  const { four, ...others } = await rowVersions();
  expect(four).toBeDefined();
  expect(others).toEqual(before);
  expect(published.at(-1)).toEqual([sourceId, 1]);
});
