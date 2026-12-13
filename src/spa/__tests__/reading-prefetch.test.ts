import { expect, setSystemTime, test } from "bun:test";
import type { Article } from "#shared/contracts/responses.ts";
import { strictFake } from "#shared/__tests__/strict-fake.ts";
import { offlineUnread, prefetchNext } from "../preferences.ts";
import { ArticleFetches, neighbours } from "../reading-prefetch.ts";

test("prefetching and offline reading both default to off", () => {
  expect(prefetchNext.get()).toBe(false);
  expect(offlineUnread.get()).toBe(false);
});

test("neighbours returns the next then the previous article", () => {
  const items = ["a", "b", "c"];
  expect(neighbours(items, 1)).toEqual(["c", "a"]);
  expect(neighbours(items, 0)).toEqual(["b"]);
  expect(neighbours(items, 2)).toEqual(["b"]);
  expect(neighbours(["a"], 0)).toEqual([]);
  expect(neighbours(items, undefined)).toEqual([]);
});

const primaryPress = strictFake<PointerEvent>({
  button: 0,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
});

function countingFetches(respond: (id: number) => Promise<Article>) {
  const calls: number[] = [];
  const fetches = new ArticleFetches((id) => {
    calls.push(id);
    return respond(id);
  });
  return { calls, fetches };
}

const article = (id: number) => strictFake<Article>({ id });

test("an open adopts the article its press already fetched", async () => {
  const { calls, fetches } = countingFetches(async (id) => article(id));
  fetches.press(primaryPress, 7, undefined);
  await Bun.sleep(0);
  const opened = fetches.open(7);
  expect(await opened.request).toEqual(article(7));
  expect(calls).toEqual([7]);
});

test("an open fetches again when its press failed", async () => {
  let attempt = 0;
  const { calls, fetches } = countingFetches(async (id) => {
    attempt += 1;
    if (attempt === 1) throw new Error("offline");
    return article(id);
  });
  fetches.press(primaryPress, 7, undefined);
  await Bun.sleep(0);
  expect(await fetches.open(7).request).toEqual(article(7));
  expect(calls).toEqual([7, 7]);
});

test("an open of another article does not adopt the press", async () => {
  const { calls, fetches } = countingFetches(async (id) => article(id));
  fetches.press(primaryPress, 7, undefined);
  await Bun.sleep(0);
  expect(await fetches.open(8).request).toEqual(article(8));
  expect(await fetches.open(7).request).toEqual(article(7));
  expect(calls).toEqual([7, 8, 7]);
});

test("cancelling a press aborts only a request the press started", () => {
  const { fetches } = countingFetches(() => new Promise(() => {}));
  const opened = fetches.open(7);
  fetches.press(primaryPress, 7, undefined);
  fetches.cancelPress();
  expect(opened.controller.signal.aborted).toBe(false);

  fetches.press(primaryPress, 8, undefined);
  const pressed = fetches.open(8);
  fetches.press(primaryPress, 9, undefined);
  const nine = fetches.open(9);
  fetches.press(primaryPress, 10, undefined);
  fetches.cancelPress();
  expect(pressed.controller.signal.aborted).toBe(false);
  expect(nine.controller.signal.aborted).toBe(false);
});

test("an open adopts the article fetched ahead for it", async () => {
  const { calls, fetches } = countingFetches(async (id) => article(id));
  fetches.fetchAhead(7);
  await Bun.sleep(0);
  expect(await fetches.open(7).request).toEqual(article(7));
  expect(calls).toEqual([7]);
});

test("an open fetches again once the article fetched ahead is a minute old", async () => {
  const { calls, fetches } = countingFetches(async (id) => article(id));
  const start = Date.now();
  try {
    setSystemTime(start);
    fetches.fetchAhead(7);
    await Bun.sleep(0);
    setSystemTime(start + 60_000);

    expect(await fetches.open(7).request).toEqual(article(7));
    expect(calls).toEqual([7, 7]);
  } finally {
    setSystemTime();
  }
});
