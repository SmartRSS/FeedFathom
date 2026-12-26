import { afterAll, beforeEach, expect, test } from "bun:test";
import { SQL } from "bun";
import { strictFake } from "#shared/__tests__/strict-fake.ts";
import {
  cursorPublishedAtHeader,
  unreadCountsHeader,
} from "#shared/contracts/headers.ts";
import { articlesResponse } from "#shared/contracts/responses.ts";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";
import { createDrizzleConnection } from "#platform/db/connection.ts";
import { UsersDataService } from "#features/auth/user-data-service.ts";
import { ArticlesDataService } from "#features/feeds/article-data-service.ts";
import { SourcesDataService } from "#features/feeds/source-data-service.ts";
import { UserSourcesDataService } from "#features/feeds/user-source-data-service.ts";
import {
  createReaderRoutes,
  type ReaderRouteServices,
} from "#features/reader/routes.ts";
import { resetDisposableDatabase } from "../../../__tests__/reset-disposable-database.ts";

const databaseUrl = requireDisposableDatabaseUrl();
const client = new SQL(databaseUrl);
const drizzleConnection = createDrizzleConnection(databaseUrl);
const usersDataService = new UsersDataService(drizzleConnection);
const userSourcesDataService = new UserSourcesDataService(
  drizzleConnection,
  new SourcesDataService(drizzleConnection),
);
const reader = createReaderRoutes(
  strictFake<ReaderRouteServices>(
    {
      articlesDataService: new ArticlesDataService(drizzleConnection),
      feedRequests: strictFake({}, "feedRequests"),
      foldersDataService: strictFake({}, "foldersDataService"),
      userSourcesDataService,
      usersDataService,
    },
    "readerServices",
  ),
);

let cookie = "";
let ids = new Map<string, number>();
let sources = { other: 0, stranger: 0, subscribed: 0 };

afterAll(async () => {
  await drizzleConnection.$client.close();
  await client.close();
});

async function addSource(url: string) {
  const [source] = await client<{ id: number }[]>`
    INSERT INTO sources (url, home_url, kind, last_success, not_before)
    VALUES (${url}, ${url}, 'feed', NOW(), NOW()) RETURNING id`;
  return source!.id;
}

async function addArticle(sourceId: number, title: string) {
  const [article] = await client<{ id: string }[]>`
    INSERT INTO articles (source_id, guid, author, title, url, content, published_at, updated_at, last_seen_in_feed_at)
    VALUES (${sourceId}, ${title}, 'a', ${title}, '', ${`<p>${title}</p>`}, NOW(), NOW(), NOW())
    RETURNING id`;
  ids.set(title, Number(article!.id));
}

beforeEach(async () => {
  await resetDisposableDatabase();

  const [user] = await client<{ id: number }[]>`
    INSERT INTO users (email, name, password, status)
    VALUES ('reader@example.test', 'reader', 'x', 'active') RETURNING id`;
  sources = {
    other: await addSource("https://other.test/feed"),
    stranger: await addSource("https://stranger.test/feed"),
    subscribed: await addSource("https://subscribed.test/feed"),
  };
  for (const sourceId of [sources.subscribed, sources.other]) {
    // eslint-disable-next-line no-await-in-loop -- Fixture rows.
    await client`
      INSERT INTO user_sources (user_id, source_id, name, created_at)
      VALUES (${user!.id}, ${sourceId}, 'sub', NOW() - INTERVAL '60 days')`;
  }
  ids = new Map();
  await addArticle(sources.subscribed, "Kubernetes networking");
  await addArticle(sources.subscribed, "Sourdough starter");
  await addArticle(sources.subscribed, "Garden notes");
  await addArticle(sources.other, "Kubernetes operators");
  await addArticle(sources.stranger, "Kubernetes secrets");
  await userSourcesDataService.recomputeUnreadCounts(
    [sources.subscribed, sources.other],
    user!.id,
  );
  cookie = `sid=${await usersDataService.createSession(user!.id, "x", "Browser")}`;
});

const idOf = (title: string) => ids.get(title) ?? 0;

function call(method: string, body: unknown, authed = true) {
  return reader.handle(
    new Request("http://localhost/api/articles", {
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        ...(authed ? { cookie } : {}),
      },
      method,
    }),
  );
}

async function titles(body: unknown) {
  const response = await call("POST", body);
  expect(response.status).toBe(200);
  const listed: { title: string }[] = await response.json();
  return listed.map(({ title }) => title).toSorted();
}

test("marking articles read moves them between the filters and recounts the badge", async () => {
  const read = await call("PATCH", {
    articleIdList: [idOf("Kubernetes networking"), idOf("Sourdough starter")],
    read: true,
  });

  expect(read.status).toBe(200);
  expect(await read.json()).toEqual([
    idOf("Kubernetes networking"),
    idOf("Sourdough starter"),
  ]);
  expect(read.headers.get(unreadCountsHeader)).toBe(
    JSON.stringify({ [sources.subscribed]: 1 }),
  );
  const subscribed = [sources.subscribed];
  expect(await titles({ sources: subscribed })).toEqual(["Garden notes"]);
  expect(await titles({ filter: "unread", sources: subscribed })).toEqual([
    "Garden notes",
  ]);
  expect(await titles({ filter: "read", sources: subscribed })).toEqual([
    "Kubernetes networking",
    "Sourdough starter",
  ]);
  expect(await titles({ filter: "all", sources: subscribed })).toEqual([
    "Garden notes",
    "Kubernetes networking",
    "Sourdough starter",
  ]);
  expect(
    (await call("POST", { filter: "everything", sources: subscribed })).status,
  ).toBe(422);

  const unread = await call("PATCH", {
    articleIdList: [idOf("Sourdough starter")],
    read: false,
  });

  expect(unread.status).toBe(200);
  expect(unread.headers.get(unreadCountsHeader)).toBe(
    JSON.stringify({ [sources.subscribed]: 2 }),
  );
  expect(await titles({ filter: "read", sources: subscribed })).toEqual([
    "Kubernetes networking",
  ]);
  expect((await call("PATCH", { articleIdList: [], read: true })).status).toBe(
    422,
  );
  expect(
    (
      await call(
        "PATCH",
        { articleIdList: [idOf("Garden notes")], read: true },
        false,
      )
    ).status,
  ).toBe(401);
  expect(await titles({ filter: "read", sources: subscribed })).toEqual([
    "Kubernetes networking",
  ]);
});

test("a search covers every subscription, whatever sources are selected", async () => {
  const everywhere = ["Kubernetes networking", "Kubernetes operators"];

  expect(await titles({ query: "  kubernetes ", sources: [] })).toEqual(
    everywhere,
  );
  expect(
    await titles({ query: "kubernetes", sources: [sources.subscribed] }),
  ).toEqual(everywhere);
  expect(
    await titles({ query: "sourdough", sources: [sources.other] }),
  ).toEqual(["Sourdough starter"]);
  expect((await call("POST", { query: "   ", sources: [] })).status).toBe(422);
  expect(
    (await call("POST", { query: "x".repeat(201), sources: [] })).status,
  ).toBe(422);
  expect(await titles({ sources: [] })).toEqual([]);
});

test("removing every loaded article works past the source-list cap", async () => {
  const rows = await client<{ id: string }[]>`
    INSERT INTO articles (source_id, guid, author, title, url, content, published_at, last_seen_in_feed_at)
    SELECT ${sources.other}, 'bulk' || n, 'a', 'bulk', '', '', NOW(), NOW()
    FROM generate_series(1, 1200) n
    RETURNING id`;
  const bulk = rows.map((row) => Number(row.id));

  const removed = await call("DELETE", { removedArticleIdList: bulk });

  expect(removed.status).toBe(200);
  expect(await removed.json()).toHaveLength(1200);
  expect(removed.headers.get(unreadCountsHeader)).toBe(
    JSON.stringify({ [sources.other]: 1 }),
  );
});

test("a list pages on after its last row was pruned", async () => {
  await client`DELETE FROM articles`;
  for (const [index, title] of ["newest", "seen", "next", "last"].entries()) {
    /* eslint-disable no-await-in-loop -- Fixture rows. */
    await addArticle(sources.subscribed, title);
    await client`
      UPDATE articles SET published_at = NOW() - ${index} * INTERVAL '1 hour'
      WHERE id = ${ids.get(title)!}`;
    /* eslint-enable no-await-in-loop */
  }
  const cursor = ids.get("seen")!;
  const [seen] = await client<{ published_at: Date }[]>`
    SELECT published_at FROM articles WHERE id = ${cursor}`;
  const page = async (headers: Record<string, string>) => {
    const response = await reader.handle(
      new Request("http://localhost/api/articles", {
        body: JSON.stringify({ cursor, sources: [sources.subscribed] }),
        headers: { "content-type": "application/json", cookie, ...headers },
        method: "POST",
      }),
    );
    const rows = articlesResponse.assert(await response.json());
    return rows.map(({ title }) => title);
  };
  const publishedAt = {
    [cursorPublishedAtHeader]: seen!.published_at.toISOString(),
  };
  expect(await page(publishedAt)).toEqual(["next", "last"]);

  await client`DELETE FROM articles WHERE id = ${cursor}`;
  expect(await page(publishedAt)).toEqual(["next", "last"]);
  for (const outOfRange of ["-010000-01-01T00:00:00.000Z", "not a date"]) {
    // eslint-disable-next-line no-await-in-loop -- One request at a time.
    expect(await page({ [cursorPublishedAtHeader]: outOfRange })).toEqual([]);
  }
  expect(
    await page({ [cursorPublishedAtHeader]: "+275760-09-13T00:00:00.000Z" }),
  ).toEqual(["newest", "next", "last"]);

  await client`DELETE FROM articles WHERE id = ${ids.get("newest")!}`;
  expect(await page(publishedAt)).toEqual(["next", "last"]);

  await client`DELETE FROM articles WHERE id <> ${ids.get("last")!}`;
  expect(await page(publishedAt)).toEqual(["last"]);
});
