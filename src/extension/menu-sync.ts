import type { FeedData } from "#shared/scanners/feed-data-type.ts";

export type MenuOperations = {
  create(properties: chrome.contextMenus.CreateProperties): Promise<void>;
  removeAll(): Promise<void>;
};

type ContextMenusApi = {
  create(
    properties: chrome.contextMenus.CreateProperties,
    callback: () => void,
  ): number | string;
  removeAll(callback: () => void): void;
};

type RuntimeErrors = {
  readonly lastError?: { message?: string } | undefined;
};

const callbackPromise = (
  operation: (callback: () => void) => void,
  runtime: RuntimeErrors,
): Promise<void> =>
  new Promise((resolve, reject) => {
    operation(() => {
      const error = runtime.lastError;
      if (error)
        reject(new Error(error.message ?? "Extension operation failed"));
      else resolve();
    });
  });

export const contextMenuOperations = (
  api: ContextMenusApi,
  runtime: RuntimeErrors,
): MenuOperations => ({
  create: (properties) =>
    callbackPromise((callback) => {
      api.create(properties, callback);
    }, runtime),
  removeAll: () =>
    callbackPromise((callback) => api.removeAll(callback), runtime),
});

export type Schedule = (callback: () => void, delayMs: number) => () => void;

export const timerSchedule: Schedule = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
};

export const menuDebounceMs = 300;
export const subscribeMenuId = "FeedFathom";
export const newsletterMenuId = "FeedFathom_newsletter";

export const createMenuSync = (menus: MenuOperations, schedule: Schedule) => {
  let wanted: FeedData[] | null = null;
  let dirty = false;
  let running = false;
  let cancelPending: (() => void) | undefined;

  const build = async (feeds: FeedData[]) => {
    await Promise.all([
      menus.create({
        contexts: ["action"],
        id: newsletterMenuId,
        title: "newsletter",
      }),
      menus.create({
        contexts: ["action"],
        id: subscribeMenuId,
        title: "Subscribe",
      }),
    ]);
    if (dirty) return;
    const uniqueFeeds = new Map(feeds.map((feed) => [feed.url, feed]));
    await Promise.all(
      Array.from(uniqueFeeds.values(), (feed) =>
        menus.create({
          contexts: ["action"],
          id: feed.url,
          parentId: subscribeMenuId,
          title: feed.title,
        }),
      ),
    );
  };

  const apply = async () => {
    if (running) return;
    running = true;
    /* eslint-disable no-await-in-loop -- Each pass must finish before the next starts. */
    while (dirty) {
      dirty = false;
      const feeds = wanted;
      try {
        await menus.removeAll();
        if (feeds && !dirty) await build(feeds);
      } catch (error) {
        console.warn("FeedFathom could not rebuild its context menu", error);
      }
    }
    /* eslint-enable no-await-in-loop */
    running = false;
  };

  const request = (feeds: FeedData[] | null) => {
    wanted = feeds;
    dirty = true;
    void apply();
  };

  return {
    clear(): void {
      cancelPending?.();
      cancelPending = undefined;
      request(null);
    },
    show(feeds: FeedData[]): void {
      cancelPending?.();
      cancelPending = schedule(() => {
        cancelPending = undefined;
        request(feeds);
      }, menuDebounceMs);
    },
  };
};
