import type { FeedData } from "#shared/scanners/feed-data-type.ts";
import { isFeedDataList } from "./messages.ts";
import type { Fetch } from "./reader-fetch.ts";
import {
  canonicalizeInstance,
  targetUrl,
  type InstanceOrigin,
  type OpenTarget,
} from "./url-helpers.ts";

type StoredSettings = {
  instance: string;
  showBadge: boolean;
  showOpenRss: boolean;
};
type Settings = Omit<StoredSettings, "instance"> & {
  instance: string | undefined;
};

export const settingsFrom = (stored: Record<string, unknown>): Settings => ({
  instance:
    typeof stored["instance"] === "string" ? stored["instance"] : undefined,
  showBadge: stored["showBadge"] !== false,
  showOpenRss: stored["showOpenRss"] === true,
});

export const readSettings = async (): Promise<Settings> => {
  try {
    return settingsFrom(await chrome.storage.sync.get(null));
  } catch {
    return settingsFrom({});
  }
};

export const writeSettings = (
  changes: Partial<StoredSettings>,
): Promise<void> => chrome.storage.sync.set(changes);

export const clearInstance = (): Promise<void> =>
  chrome.storage.sync.remove("instance");

export const onBadgeTurnedOff = (callback: () => void): void => {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "sync" && changes["showBadge"]?.newValue === false)
      callback();
  });
};

export const storeFoundFeeds = (feeds: FeedData[]): Promise<void> =>
  chrome.storage.session.set({ feedsData: feeds });

export const forgetFoundFeeds = (): Promise<void> =>
  chrome.storage.session.remove("feedsData");

export const readFoundFeeds = async (): Promise<FeedData[] | undefined> => {
  const { feedsData } = await chrome.storage.session.get("feedsData");
  return isFeedDataList(feedsData) ? feedsData : undefined;
};

export const getInstanceUrl = async (): Promise<InstanceOrigin | null> => {
  const { instance } = await readSettings();
  if (instance === undefined) return null;
  return canonicalizeInstance(instance) ?? null;
};

export const openTarget = async (target: OpenTarget): Promise<void> => {
  const url = targetUrl(target, await getInstanceUrl());
  if (url) await chrome.tabs.create({ url });
  else await chrome.runtime.openOptionsPage();
};

export const pingInstance = async (
  instance: InstanceOrigin,
  fetchImplementation: Fetch = fetch,
): Promise<boolean> => {
  try {
    const response = await fetchImplementation(`${instance}/api/session`, {
      credentials: "include",
    });
    return response.ok;
  } catch {
    return false;
  }
};
