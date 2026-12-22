import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createDrizzleConnection } from "#platform/db/connection.ts";
import { sources } from "#platform/db/schemas/sources.ts";
import { users } from "#platform/db/schemas/users.ts";
import { userSources } from "#platform/db/schemas/user-sources.ts";
import { SourcesDataService } from "#features/feeds/source-data-service.ts";
import { migrateDatabase } from "../../../migrator.ts";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";

const databaseUrl = requireDisposableDatabaseUrl();
await migrateDatabase(databaseUrl, "./drizzle", { deadline: 5_000 });
const drizzleConnection = createDrizzleConnection(databaseUrl);
const sourcesDataService = new SourcesDataService(drizzleConnection);

const fetched = (facts: { notBefore?: Date } = {}) => ({
  cached: false,
  trigger: "poll" as const,
  ...facts,
});

async function succeededAgo(sourceId: number, ms: number) {
  await sourcesDataService.successSource(sourceId, fetched());
  await drizzleConnection
    .update(sources)
    .set({ lastSuccess: new Date(Date.now() - ms) })
    .where(eq(sources.id, sourceId));
}

async function addFeedSource(url: string) {
  return await sourcesDataService.addSource({
    homeUrl: url,
    kind: "feed",
    url,
  });
}

test("successSource clamps notBefore to the 5-minute floor even for a shorter cache lifetime", async () => {
  const source = await addFeedSource(
    "https://source-scheduling.test/short-cache",
  );
  const before = Date.now();
  await sourcesDataService.successSource(
    source.id,
    fetched({ notBefore: new Date() }),
  );

  const refreshed = await sourcesDataService.findSourceById(source.id);
  expect(refreshed?.notBefore?.getTime()).toBeGreaterThanOrEqual(
    before + 5 * 60_000,
  );
});

test("successSource honors a cache lifetime longer than the floor", async () => {
  const source = await addFeedSource(
    "https://source-scheduling.test/long-cache",
  );
  const notBefore = new Date(Date.now() + 60 * 60_000);
  await sourcesDataService.successSource(source.id, fetched({ notBefore }));

  const refreshed = await sourcesDataService.findSourceById(source.id);
  expect(refreshed?.notBefore?.getTime()).toBe(notBefore.getTime());
});

async function minutesUntilDue(sourceId: number) {
  const source = await sourcesDataService.findSourceById(sourceId);
  return Math.round(
    ((source?.notBefore?.getTime() ?? 0) - Date.now()) / 60_000,
  );
}

const failedTimes = async (sourceId: number, recentFailures: number) => {
  await drizzleConnection
    .update(sources)
    .set({ recentFailures })
    .where(eq(sources.id, sourceId));
};

test("failSource backs off with the square of the failures, up to a day", async () => {
  const source = await addFeedSource("https://source-scheduling.test/fails");

  const waits: number[] = [];
  for (const earlier of [0, 1, 2, 16, 50_000]) {
    /* eslint-disable no-await-in-loop -- One row is failed step by step. */
    await failedTimes(source.id, earlier);
    await sourcesDataService.failSource(source.id, "boom");
    waits.push(await minutesUntilDue(source.id));
    /* eslint-enable no-await-in-loop */
  }

  expect(waits).toEqual([5, 20, 45, 1445, 1445]);
});

test("a feed that says it is gone is asked once more, then weekly", async () => {
  const source = await addFeedSource("https://source-scheduling.test/gone");

  await sourcesDataService.failSource(source.id, "gone", true);
  expect(await minutesUntilDue(source.id)).toBe(5);

  await sourcesDataService.failSource(source.id, "gone", true);
  expect(await minutesUntilDue(source.id)).toBe(7 * 24 * 60);
});

test("a new URL makes a failing source due and leaves a healthy one's schedule", async () => {
  const failing = await addFeedSource("https://source-scheduling.test/typo");
  const healthy = await addFeedSource("https://source-scheduling.test/healthy");
  await failedTimes(failing.id, 9);
  await sourcesDataService.failSource(failing.id, "boom");
  await sourcesDataService.successSource(
    healthy.id,
    fetched({ notBefore: new Date(Date.now() + 60 * 60_000) }),
  );

  await sourcesDataService.updateSourceUrl(failing.url, `${failing.url}-fixed`);
  await sourcesDataService.updateSourceUrl(healthy.url, `${healthy.url}-moved`);

  expect(await minutesUntilDue(failing.id)).toBeLessThanOrEqual(0);
  expect(await minutesUntilDue(healthy.id)).toBe(60);
});

test("getSourcesToProcess only returns feed sources whose notBefore has passed", async () => {
  const due = await addFeedSource("https://source-scheduling.test/due");

  const notYetDue = await addFeedSource(
    "https://source-scheduling.test/not-due",
  );
  await sourcesDataService.successSource(
    notYetDue.id,
    fetched({ notBefore: new Date(Date.now() + 60 * 60_000) }),
  );

  const result = await sourcesDataService.getSourcesToProcess();
  const ids = result.map((row) => row.id);
  expect(ids).toContain(due.id);
  expect(ids).not.toContain(notYetDue.id);
});

test("a source scheduled a year away is due once two weeks have passed", async () => {
  const source = await addFeedSource("https://source-scheduling.test/frozen");
  const attemptedDaysAgo = async (days: number) => {
    await drizzleConnection
      .update(sources)
      .set({
        lastAttempt: new Date(Date.now() - days * 86_400_000),
        notBefore: new Date(Date.now() + 300 * 86_400_000),
      })
      .where(eq(sources.id, source.id));
    const due = await sourcesDataService.getSourcesToProcess();
    return due.some(({ id }) => id === source.id);
  };

  expect(await attemptedDaysAgo(13)).toBe(false);
  expect(await attemptedDaysAgo(15)).toBe(true);
});

test("findSourceById and listAllSources count a source's subscribers", async () => {
  const source = await addFeedSource(
    `https://source-scheduling.test/${Bun.randomUUIDv7()}`,
  );
  const subscribers = await drizzleConnection
    .insert(users)
    .values(
      ["a", "b"].map((name) => ({
        email: `${name}-${Bun.randomUUIDv7()}@source-scheduling.test`,
        name,
        password: "x",
      })),
    )
    .returning({ id: users.id });
  await drizzleConnection.insert(userSources).values(
    subscribers.map(({ id }) => ({
      name: "sub",
      parentId: null,
      sourceId: source.id,
      userId: id,
    })),
  );

  expect(
    (await sourcesDataService.findSourceById(source.id))?.subscriberCount,
  ).toBe(2);
  const listed = await sourcesDataService.listAllSources(
    "subscriberCount",
    "desc",
  );
  expect(listed.find(({ id }) => id === source.id)?.subscriberCount).toBe(2);
});

test("getSourcesDueFaviconRefresh picks a source parsed hours before the daily run", async () => {
  const hoursAgo = await addFeedSource("https://source-scheduling.test/hours");
  await succeededAgo(hoursAgo.id, 6 * 60 * 60_000);
  const daysAgo = await addFeedSource("https://source-scheduling.test/days");
  await succeededAgo(daysAgo.id, 2 * 24 * 60 * 60_000);
  const neverFetched = await addFeedSource(
    "https://source-scheduling.test/never",
  );
  const email = await sourcesDataService.addSource({
    homeUrl: "https://source-scheduling.test",
    kind: "email",
    url: "newsletter@source-scheduling.test",
  });
  await sourcesDataService.successSource(email.id, fetched());

  const dueIds = new Set(
    (await sourcesDataService.getSourcesDueFaviconRefresh()).map(
      (source) => source.id,
    ),
  );
  expect(dueIds.has(hoursAgo.id)).toBe(true);
  expect(dueIds.has(daysAgo.id)).toBe(false);
  expect(dueIds.has(neverFetched.id)).toBe(false);
  expect(dueIds.has(email.id)).toBe(false);
});

test("getSourcesDueFaviconRefresh lists sources without an icon first", async () => {
  const withIcon = await addFeedSource("https://source-scheduling.test/icon");
  await sourcesDataService.successSource(withIcon.id, fetched());
  await sourcesDataService.updateFavicon(
    withIcon.id,
    Buffer.from("icon"),
    "image/png",
  );
  const withoutIcon = await addFeedSource(
    "https://source-scheduling.test/no-icon",
  );
  await sourcesDataService.successSource(withoutIcon.id, fetched());

  const due = (await sourcesDataService.getSourcesDueFaviconRefresh()).filter(
    ({ id }) => id === withIcon.id || id === withoutIcon.id,
  );
  expect(due).toEqual([
    { hasFavicon: false, homeUrl: withoutIcon.homeUrl, id: withoutIcon.id },
    { hasFavicon: true, homeUrl: withIcon.homeUrl, id: withIcon.id },
  ]);
});

test("a postponed feed leaves the gather until its retry time", async () => {
  const source = await addFeedSource("https://source-scheduling.test/blocked");
  const due = async () =>
    (await sourcesDataService.getSourcesToProcess()).some(
      ({ id }) => id === source.id,
    );
  expect(await due()).toBe(true);

  await sourcesDataService.postponeSource(source.id, Date.now() + 60_000);
  expect(await due()).toBe(false);

  await sourcesDataService.postponeSource(source.id, Date.now() - 60_000);
  expect(await due()).toBe(true);
});
