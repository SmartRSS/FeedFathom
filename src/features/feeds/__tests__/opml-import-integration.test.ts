import { expect, test } from "bun:test";
import { SQL } from "bun";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";
import { OpmlImportService } from "#features/feeds/opml-import-service.ts";
import { SourcesDataService } from "#features/feeds/source-data-service.ts";
import { createDrizzleConnection } from "#platform/db/connection.ts";
import { resetDisposableDatabase } from "../../../__tests__/reset-disposable-database.ts";

test("repeat OPML imports restore missing subscriptions and preserve existing state", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const connection = createDrizzleConnection(databaseUrl);
  const queued: number[] = [];
  const importer = new OpmlImportService(
    connection,
    {
      async fetchSubscribed(ids) {
        queued.push(...ids);
      },
    },
    new SourcesDataService(connection),
  );
  const tree = [
    {
      children: [
        {
          homeUrl: "",
          name: "Keep",
          type: "source" as const,
          xmlUrl: "https://keep.test/feed",
        },
        {
          homeUrl: "",
          name: "Restore",
          type: "source" as const,
          xmlUrl: "https://restore.test/feed",
        },
      ],
      name: "Backup",
      type: "folder" as const,
    },
  ];
  try {
    await resetDisposableDatabase();
    const [user] = await client<
      { id: number }[]
    >`INSERT INTO users (email, name, password) VALUES ('import@example.test', 'import', 'x') RETURNING id`;
    const userId = user!.id;
    await importer.insertTree(userId, tree);
    const [kept] = await client<
      { source_id: number }[]
    >`SELECT source_id FROM user_sources WHERE name = 'Keep'`;
    const [folder] = await client<
      { id: number }[]
    >`INSERT INTO user_folders (user_id, name) VALUES (${userId}, 'Moved') RETURNING id`;
    await client`UPDATE user_sources SET parent_id = ${folder!.id}, name = 'Renamed' WHERE source_id = ${kept!.source_id}`;
    await client`INSERT INTO user_articles (user_id, source_id, guid, read_at) VALUES (${userId}, ${kept!.source_id}, 'read-entry', '2026-01-01')`;
    const before =
      await client`SELECT * FROM user_sources WHERE source_id = ${kept!.source_id}`;
    const readState = await client`SELECT * FROM user_articles`;
    await client`DELETE FROM user_sources WHERE name = 'Restore'`;
    queued.length = 0;
    await Promise.all([
      importer.insertTree(userId, tree),
      importer.insertTree(userId, tree),
    ]);
    expect(await client`SELECT * FROM user_sources`).toHaveLength(2);
    expect(
      await client`SELECT * FROM user_sources WHERE source_id = ${kept!.source_id}`,
    ).toEqual(before);
    expect(await client`SELECT * FROM user_articles`).toEqual(readState);
    expect(await client`SELECT * FROM user_folders`).toHaveLength(2);
    expect(queued).toHaveLength(1);
    const [restored] =
      await client`SELECT f.name FROM user_sources s JOIN user_folders f ON f.id = s.parent_id WHERE s.name = 'Restore'`;
    expect(restored!.name).toBe("Backup");
    await importer.insertTree(userId, tree);
    expect(await client`SELECT * FROM user_sources`).toHaveLength(2);
    expect(await client`SELECT * FROM user_folders`).toHaveLength(2);
    expect(queued).toHaveLength(1);
    await client`DELETE FROM user_sources WHERE name = 'Restore'`;
    await client`DELETE FROM user_folders WHERE name = 'Backup'`;
    await importer.insertTree(userId, tree);
    expect(await client`SELECT * FROM user_sources`).toHaveLength(2);
    expect(await client`SELECT * FROM user_folders`).toHaveLength(2);
    expect(await client`SELECT * FROM user_articles`).toEqual(readState);
    expect(queued).toHaveLength(2);
  } finally {
    await connection.$client.close();
    await client.close();
  }
});

const feed = (name: string) => ({
  homeUrl: "",
  name,
  type: "source" as const,
  xmlUrl: `https://${name}.test/feed`,
});

test("importing a different tree merges same-named folders and leaves existing subscriptions alone", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const connection = createDrizzleConnection(databaseUrl);
  const batches: number[][] = [];
  const importer = new OpmlImportService(
    connection,
    {
      async fetchSubscribed(ids) {
        batches.push([...ids]);
      },
    },
    new SourcesDataService(connection),
  );
  try {
    await resetDisposableDatabase();
    const [user] = await client<
      { id: number }[]
    >`INSERT INTO users (email, name, password) VALUES ('import@example.test', 'import', 'x') RETURNING id`;
    const userId = user!.id;
    const [news, misc] = await client<{ id: number }[]>`
      INSERT INTO user_folders (user_id, name) VALUES
        (${userId}, 'News'), (${userId}, 'Misc')
      RETURNING id`;
    for (const [name, folderId] of [
      ["news", news!.id],
      ["misc", misc!.id],
      ["loose", null],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- three fixture rows.
      await client`
        WITH source AS (
          INSERT INTO sources (url, home_url)
          VALUES (${feed(name).xmlUrl}, ${`https://${name}.test`})
          RETURNING id
        )
        INSERT INTO user_sources (user_id, source_id, name, parent_id)
        SELECT ${userId}, id, ${`My ${name}`}, ${folderId} FROM source`;
    }
    const existing = await client<
      { source_id: number }[]
    >`SELECT * FROM user_sources ORDER BY source_id`;

    await importer.insertTree(userId, [
      {
        children: [
          {
            children: [feed("news"), feed("fresh")],
            name: "News",
            type: "folder",
          },
          feed("misc"),
          feed("loose"),
          feed("tech"),
        ],
        name: "Tech",
        type: "folder",
      },
    ]);

    expect(
      (
        await client<
          { name: string }[]
        >`SELECT name FROM user_folders ORDER BY name`
      ).map((row) => row.name),
    ).toEqual(["Misc", "News", "Tech"]);
    expect(
      await client`SELECT * FROM user_sources WHERE source_id IN ${client(existing.map((row) => row.source_id))} ORDER BY source_id`,
    ).toEqual(existing);
    expect([
      ...(await client<{ folder: string; name: string }[]>`
        SELECT s.name, f.name AS folder FROM user_sources s
        JOIN user_folders f ON f.id = s.parent_id
        WHERE s.name IN ('fresh', 'tech') ORDER BY s.name`),
    ]).toEqual([
      { folder: "News", name: "fresh" },
      { folder: "Tech", name: "tech" },
    ]);
    const [fresh] = await client<
      { parent_id: number }[]
    >`SELECT parent_id FROM user_sources WHERE name = 'fresh'`;
    expect(fresh!.parent_id).toBe(news!.id);
    expect(await client`SELECT * FROM user_sources`).toHaveLength(5);
    expect(await client`SELECT * FROM sources`).toHaveLength(5);
    const urlOf = async (id: number) =>
      (
        await client<
          { url: string }[]
        >`SELECT url FROM sources WHERE id = ${id}`
      ).at(0)?.url ?? "";
    expect(batches).toHaveLength(1);
    expect((await Promise.all(batches.flat().map(urlOf))).toSorted()).toEqual([
      "https://fresh.test/feed",
      "https://tech.test/feed",
    ]);
  } finally {
    await connection.$client.close();
    await client.close();
  }
});

test("overlapping imports by different users do not deadlock", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const connection = createDrizzleConnection(databaseUrl);
  const importer = new OpmlImportService(
    connection,
    { async fetchSubscribed() {} },
    new SourcesDataService(connection),
  );
  try {
    await resetDisposableDatabase();
    const users = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      SELECT 'import' || n || '@example.test', 'import', 'x'
      FROM generate_series(1, 4) n
      RETURNING id`;
    for (let round = 0; round < 3; round++) {
      const tree = Array.from({ length: 40 }, (_, index) =>
        feed(`round${round}-${index}`),
      );
      // eslint-disable-next-line no-await-in-loop -- Each round needs feeds nobody has stored yet.
      await Promise.all(
        users.map(({ id }, index) =>
          importer.insertTree(id, index % 2 === 0 ? tree : tree.toReversed()),
        ),
      );
    }
    const [subscriptions] = await client<{ total: number }[]>`
      SELECT COUNT(*)::int AS total FROM user_sources`;
    expect(subscriptions!.total).toBe(4 * 3 * 40);
  } finally {
    await connection.$client.close();
    await client.close();
  }
});

test("an import larger than one batch files every feed once, under its first folder", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const connection = createDrizzleConnection(databaseUrl);
  const queued: number[] = [];
  const importer = new OpmlImportService(
    connection,
    {
      async fetchSubscribed(ids) {
        queued.push(...ids);
      },
    },
    new SourcesDataService(connection),
  );
  try {
    await resetDisposableDatabase();
    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('import@example.test', 'import', 'x') RETURNING id`;
    await client`
      INSERT INTO sources (url, home_url)
      SELECT 'https://feed' || n || '.test/feed', 'https://feed.test'
      FROM generate_series(0, 2499, 3) n`;
    const feeds = Array.from({ length: 2_500 }, (_, index) =>
      feed(`feed${index}`),
    );
    await importer.insertTree(user!.id, [
      { children: feeds.slice(0, 1_500), name: "First", type: "folder" },
      { children: feeds.slice(1_000), name: "Second", type: "folder" },
      feed("feed7"),
    ]);

    const folders = await client<{ name: string; total: number }[]>`
      SELECT f.name, COUNT(*)::int AS total
      FROM user_sources s JOIN user_folders f ON f.id = s.parent_id
      GROUP BY f.name ORDER BY f.name`;
    expect([...folders]).toEqual([
      { name: "First", total: 1_500 },
      { name: "Second", total: 1_000 },
    ]);
    const [mismatched] = await client<{ total: number }[]>`
      SELECT COUNT(*)::int AS total
      FROM user_sources us JOIN sources s ON s.id = us.source_id
      WHERE s.url <> 'https://' || us.name || '.test/feed'`;
    expect(mismatched!.total).toBe(0);
    expect(new Set(queued).size).toBe(2_500);
    expect(queued).toHaveLength(2_500);
  } finally {
    await connection.$client.close();
    await client.close();
  }
});
