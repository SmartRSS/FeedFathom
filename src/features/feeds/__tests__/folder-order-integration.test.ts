import { expect, test } from "bun:test";
import { SQL } from "bun";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";
import { FoldersDataService } from "#features/feeds/folder-data-service.ts";
import { SourcesDataService } from "#features/feeds/source-data-service.ts";
import { UserSourcesDataService } from "#features/feeds/user-source-data-service.ts";
import { createDrizzleConnection } from "#platform/db/connection.ts";
import { resetDisposableDatabase } from "../../../__tests__/reset-disposable-database.ts";

test("folders come back by name, including after a rename", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const foldersDataService = new FoldersDataService(drizzleConnection);

  try {
    await resetDisposableDatabase();

    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('folders@example.test', 'folders', 'x') RETURNING id`;
    const names = async () =>
      (await foldersDataService.getUserFolders(user!.id)).map(
        (folder) => folder.name,
      );

    const alpha = await foldersDataService.createFolder(user!.id, "Alpha");
    await foldersDataService.createFolder(user!.id, "Beta");
    await foldersDataService.createFolder(user!.id, "Gamma");
    expect(await names()).toEqual(["Alpha", "Beta", "Gamma"]);

    await foldersDataService.renameFolder(user!.id, alpha.id, "Delta");
    expect(await names()).toEqual(["Beta", "Delta", "Gamma"]);
    const [renamed] = await client<{ touched: boolean }[]>`
      SELECT updated_at > created_at AS touched
      FROM user_folders WHERE id = ${alpha.id}`;
    expect(renamed!.touched).toBe(true);
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});

test("a subscription goes only into the root or one of the user's own folders", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const foldersDataService = new FoldersDataService(drizzleConnection);
  const userSourcesDataService = new UserSourcesDataService(
    drizzleConnection,
    new SourcesDataService(drizzleConnection),
  );

  try {
    await resetDisposableDatabase();

    const [owner, other] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('owner@example.test', 'owner', 'x'), ('other@example.test', 'other', 'x')
      RETURNING id`;
    const own = await foldersDataService.createFolder(owner!.id, "Own");
    const foreign = await foldersDataService.createFolder(other!.id, "Foreign");
    const subscribe = (parentId: null | number) =>
      userSourcesDataService.addSourceToUser(owner!.id, {
        homeUrl: "https://folders.test/",
        name: "Feed",
        parentId,
        url: "https://folders.test/feed",
      });

    expect(await subscribe(foreign.id)).toBeUndefined();
    const subscription = await subscribe(own.id);
    expect(subscription).toBeDefined();
    if (subscription === "refused") throw new Error("A feed has no owner");
    const move = (parentId: null | number) =>
      userSourcesDataService.updateUserSource(
        owner!.id,
        subscription!.source.id,
        { name: "Feed", parentId },
      );
    expect(await move(foreign.id)).toBeUndefined();
    await expect(
      client`UPDATE user_sources SET parent_id = ${foreign.id}`.execute(),
    ).rejects.toThrow("user_sources_own_folder_fk");
    expect(await move(null)).toBeDefined();
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});

test("deleting a folder never takes a subscription filed into it meanwhile", async () => {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  const drizzleConnection = createDrizzleConnection(databaseUrl);
  const foldersDataService = new FoldersDataService(drizzleConnection);

  try {
    await resetDisposableDatabase();

    const [user] = await client<{ id: number }[]>`
      INSERT INTO users (email, name, password)
      VALUES ('folders@example.test', 'folders', 'x') RETURNING id`;
    const [source] = await client<{ id: number }[]>`
      INSERT INTO sources (url, home_url)
      VALUES ('https://folders.test/feed', 'https://folders.test') RETURNING id`;
    const folder = await foldersDataService.createFolder(user!.id, "News");
    const remove = () =>
      foldersDataService.removeEmptyUserFolder(user!.id, folder.id);

    let removal: ReturnType<typeof remove> | undefined;
    await client.begin(async (transaction) => {
      await transaction`
        INSERT INTO user_sources (user_id, source_id, name, parent_id)
        VALUES (${user!.id}, ${source!.id}, 'Feed', ${folder.id})`;
      removal = remove();
      await Promise.race([removal, Bun.sleep(300)]);
    });

    expect(await removal).toBe("not-empty");
    expect(await client`SELECT id FROM user_sources`).toHaveLength(1);

    await client`DELETE FROM user_sources`;
    expect(await remove()).toBe("removed");
    expect(await remove()).toBe("not-found");

    const kept = await foldersDataService.createFolder(user!.id, "Kept");
    await client`
      INSERT INTO user_sources (user_id, source_id, name, parent_id)
      VALUES (${user!.id}, ${source!.id}, 'Feed', ${kept.id})`;
    await client`DELETE FROM users WHERE id = ${user!.id}`;
    expect(await client`SELECT id FROM user_folders`).toHaveLength(0);
    expect(await client`SELECT id FROM user_sources`).toHaveLength(0);
  } finally {
    await drizzleConnection.$client.close();
    await client.close();
  }
});
