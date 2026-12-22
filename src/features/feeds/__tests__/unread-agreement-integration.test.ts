import { expect, test } from "bun:test";
import { SQL } from "bun";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";
import { ArticlesDataService } from "#features/feeds/article-data-service.ts";
import { SourcesDataService } from "#features/feeds/source-data-service.ts";
import { UserSourcesDataService } from "#features/feeds/user-source-data-service.ts";
import { createDrizzleConnection } from "#platform/db/connection.ts";
import { resetDisposableDatabase } from "../../../__tests__/reset-disposable-database.ts";

test("the article list and the unread count agree in every read state", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const articlesDataService = new ArticlesDataService(drizzleConnection);
  const userSourcesDataService = new UserSourcesDataService(
    drizzleConnection,
    new SourcesDataService(drizzleConnection),
  );

  try {
    await resetDisposableDatabase();

    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('reader@example.test', 'reader', 'x') RETURNING id`;
    const [source] = await client<{ id: number }[]>`
      INSERT INTO sources (url, home_url, kind, last_success, not_before)
      VALUES ('https://feed.test/feed', 'https://feed.test', 'feed', NOW(), NOW())
      RETURNING id`;
    await client`
      INSERT INTO user_sources (user_id, source_id, name, created_at)
      VALUES (${user!.id}, ${source!.id}, 'sub', NOW() - INTERVAL '60 days')`;

    const addArticle = async (guid: string, updatedAt: null | string) => {
      const [article] = await client<{ id: string }[]>`
        INSERT INTO articles (source_id, guid, author, title, url, content, published_at, updated_at, last_seen_in_feed_at)
        VALUES (${source!.id}, ${guid}, 'a', ${guid}, '', 'body', NOW(),
                ${updatedAt === null ? null : client`NOW() - ${updatedAt}::interval`}, NOW())
        RETURNING id`;
      return Number(article!.id);
    };
    const setState = async (
      guid: string,
      deletedAt: null | string,
      readAt: null | string,
    ) => {
      await client`
        INSERT INTO user_articles (user_id, source_id, guid, deleted_at, read_at)
        VALUES (${user!.id}, ${source!.id}, ${guid},
                ${deletedAt === null ? null : client`NOW()`},
                ${readAt === null ? null : client`NOW() - ${readAt}::interval`})`;
    };

    const untouched = await addArticle("untouched", null);
    const removed = await addArticle("removed", null);
    const stateOnly = await addArticle("state-only", null);
    const read = await addArticle("read", null);
    const readThenEdited = await addArticle("read-then-edited", "1 hour");
    const readAfterEdit = await addArticle("read-after-edit", "3 hours");

    await setState("removed", "now", null);
    await setState("state-only", null, null);
    await setState("read", null, "1 minute");
    await setState("read-then-edited", null, "2 hours");
    await setState("read-after-edit", null, "2 hours");

    const listed = (
      await articlesDataService.getUserArticlesForSources(
        [source!.id],
        user!.id,
      )
    )
      .map((article) => article.id)
      .toSorted((left, right) => left - right);

    expect(listed).toEqual(
      [untouched, stateOnly, readThenEdited].toSorted(
        (left, right) => left - right,
      ),
    );
    expect(listed).not.toContain(removed);
    expect(listed).not.toContain(read);
    expect(listed).not.toContain(readAfterEdit);

    await userSourcesDataService.recomputeUnreadCounts([source!.id], user!.id);
    const [counted] = await client<{ unread_count: number }[]>`
      SELECT unread_count FROM user_sources WHERE user_id = ${user!.id}`;

    expect(counted!.unread_count).toBe(listed.length);
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});

test("marking read moves an article between the filters and nowhere else", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const articlesDataService = new ArticlesDataService(drizzleConnection);

  try {
    await resetDisposableDatabase();

    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('marker@example.test', 'marker', 'x') RETURNING id`;
    const [source] = await client<{ id: number }[]>`
      INSERT INTO sources (url, home_url, kind, last_success, not_before)
      VALUES ('https://mark.test/feed', 'https://mark.test', 'feed', NOW(), NOW())
      RETURNING id`;
    await client`
      INSERT INTO user_sources (user_id, source_id, name, created_at)
      VALUES (${user!.id}, ${source!.id}, 'sub', NOW() - INTERVAL '60 days')`;
    const ids = await client<{ id: string }[]>`
      INSERT INTO articles (source_id, guid, author, title, url, content, published_at, last_seen_in_feed_at)
      SELECT ${source!.id}, 'g' || n, 'a', 't' || n, '', 'body', NOW() - (n || ' minutes')::interval, NOW()
      FROM generate_series(1, 3) n
      RETURNING id`;
    const [first, second, third] = ids.map((row) => Number(row.id));

    const listed = async (filter: "all" | "read" | "unread") =>
      (
        await articlesDataService.getUserArticlesForSources(
          [source!.id],
          user!.id,
          undefined,
          filter,
        )
      )
        .map((article) => article.id)
        .toSorted((left, right) => left - right);

    await articlesDataService.removeUserArticles([third!], user!.id);
    await articlesDataService.setUserArticlesRead([first!], user!.id, true);

    expect(await listed("unread")).toEqual([second!]);
    expect(await listed("read")).toEqual([first!]);
    expect(await listed("all")).toEqual(
      [first!, second!].toSorted((left, right) => left - right),
    );

    const all = await articlesDataService.getUserArticlesForSources(
      [source!.id],
      user!.id,
      undefined,
      "all",
    );
    expect(
      all.filter((article) => article.read).map((article) => article.id),
    ).toEqual([first!]);

    await articlesDataService.setUserArticlesRead([first!], user!.id, false);
    expect(await listed("unread")).toEqual(
      [first!, second!].toSorted((left, right) => left - right),
    );
    expect(await listed("read")).toEqual([]);

    await articlesDataService.setUserArticlesRead([third!], user!.id, true);
    expect(await listed("all")).toEqual(
      [first!, second!].toSorted((left, right) => left - right),
    );
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});

test("an empty subscription counts zero unread", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const userSourcesDataService = new UserSourcesDataService(
    drizzleConnection,
    new SourcesDataService(drizzleConnection),
  );

  try {
    await resetDisposableDatabase();

    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('empty@example.test', 'empty', 'x') RETURNING id`;
    const [source] = await client<{ id: number }[]>`
      INSERT INTO sources (url, home_url, kind, last_success, not_before)
      VALUES ('https://empty.test/feed', 'https://empty.test', 'feed', NOW(), NOW())
      RETURNING id`;
    await client`
      INSERT INTO user_sources (user_id, source_id, name, created_at, unread_count)
      VALUES (${user!.id}, ${source!.id}, 'sub', NOW() - INTERVAL '60 days', 7)`;

    await userSourcesDataService.recomputeUnreadCounts([source!.id], user!.id);
    const [counted] = await client<{ unread_count: number }[]>`
      SELECT unread_count FROM user_sources WHERE user_id = ${user!.id}`;

    expect(counted!.unread_count).toBe(0);
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});

test("concurrent marks and recounts leave the badge equal to the list", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const articlesDataService = new ArticlesDataService(drizzleConnection);
  const userSourcesDataService = new UserSourcesDataService(
    drizzleConnection,
    new SourcesDataService(drizzleConnection),
  );

  try {
    await resetDisposableDatabase();
    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('fast@example.test', 'fast', 'x') RETURNING id`;
    const [source] = await client<{ id: number }[]>`
      INSERT INTO sources (url, home_url)
      VALUES ('https://fast.test/feed', 'https://fast.test') RETURNING id`;
    await client`
      INSERT INTO user_sources (user_id, source_id, name, created_at)
      VALUES (${user!.id}, ${source!.id}, 'sub', NOW() - INTERVAL '60 days')`;
    const rows = await client<{ id: string }[]>`
      INSERT INTO articles (source_id, guid, author, title, url, content, published_at, last_seen_in_feed_at)
      SELECT ${source!.id}, 'g' || n, 'a', 't' || n, '', 'body', NOW(), NOW()
      FROM generate_series(1, 40) n
      RETURNING id`;
    const ids = rows.map((row) => Number(row.id));

    for (let round = 0; round < 5; round++) {
      const marked = ids.slice(round * 6, round * 6 + 6);
      // eslint-disable-next-line no-await-in-loop -- Each round reads the badge the last one left.
      await Promise.all([
        ...marked.map((id) =>
          articlesDataService.setUserArticlesRead([id], user!.id, true),
        ),
        userSourcesDataService.recomputeUnreadCounts([source!.id]),
        userSourcesDataService.recomputeUnreadCounts([source!.id], user!.id),
      ]);
      // eslint-disable-next-line no-await-in-loop -- Each round reads the badge the last one left.
      const [badge] = await client<{ unread_count: number }[]>`
        SELECT unread_count FROM user_sources`;
      expect(badge!.unread_count).toBe(ids.length - (round + 1) * 6);
    }
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});

test("an article dated in the future stays read once marked, until it is edited", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const articlesDataService = new ArticlesDataService(drizzleConnection);

  try {
    await resetDisposableDatabase();
    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('ahead@example.test', 'ahead', 'x') RETURNING id`;
    const [source] = await client<{ id: number }[]>`
      INSERT INTO sources (url, home_url)
      VALUES ('https://ahead.test/feed', 'https://ahead.test') RETURNING id`;
    const sourceId = source!.id;
    await client`
      INSERT INTO user_sources (user_id, source_id, name, created_at)
      VALUES (${user!.id}, ${sourceId}, 'sub', NOW() - INTERVAL '60 days')`;
    const ahead = new Date(Date.now() + 5 * 60 * 60_000);
    const article = {
      author: "a",
      content: "body",
      guid: "ahead",
      publishedAt: ahead,
      sourceId,
      title: "Ahead",
      updatedAt: ahead,
      url: "https://ahead.test/1",
    };
    await articlesDataService.batchUpsertArticles([article]);
    const [row] = await client<{ id: string }[]>`SELECT id FROM articles`;
    const id = Number(row!.id);
    const listed = async () =>
      (
        await articlesDataService.getUserArticlesForSources(
          [sourceId],
          user!.id,
        )
      ).length;

    const marked = await articlesDataService.setUserArticlesRead(
      [id],
      user!.id,
      true,
    );
    expect(marked.unreadCounts).toEqual({ [sourceId]: 0 });
    expect(await listed()).toBe(0);

    await articlesDataService.batchUpsertArticles([
      { ...article, content: "edited" },
    ]);
    expect(await listed()).toBe(1);

    await articlesDataService.setUserArticlesRead([id], user!.id, true);
    await articlesDataService.setUserArticlesRead([id], user!.id, false);
    expect(await listed()).toBe(1);
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});
