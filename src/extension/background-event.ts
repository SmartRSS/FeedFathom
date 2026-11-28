import { isReaderRequest } from "#shared/reader-bridge.ts";
import { badgeColor, formatBadgeCount } from "./badge.ts";
import {
  contextMenuOperations,
  createMenuSync,
  newsletterMenuId,
  subscribeMenuId,
  timerSchedule,
} from "./menu-sync.ts";
import { isListFeedsMessage, isVisibilityLostMessage } from "./messages.ts";
import { handleReaderRequest } from "./reader-fetch.ts";
import {
  forgetFoundFeeds,
  getInstanceUrl,
  onBadgeTurnedOff,
  openTarget,
  readSettings,
  storeFoundFeeds,
} from "./settings.ts";

let menuSync: ReturnType<typeof createMenuSync> | undefined;
if (chrome.contextMenus) {
  menuSync = createMenuSync(
    contextMenuOperations(chrome.contextMenus, chrome.runtime),
    timerSchedule,
  );
  chrome.contextMenus.onClicked.addListener((info) => {
    if (info.menuItemId === subscribeMenuId) return;
    void openTarget(
      info.menuItemId === newsletterMenuId
        ? "newsletter"
        : { feedUrl: String(info.menuItemId) },
    );
  });
} else {
  void chrome.action.setPopup({ popup: "popup.html" });
}

const setTabBadge = (tabId: number, feedsFound: number): void => {
  void chrome.action.setBadgeText({
    tabId,
    text: formatBadgeCount(feedsFound),
  });
};
const clearTabBadge = (tabId: number): void => setTabBadge(tabId, 0);

try {
  void chrome.action.setBadgeBackgroundColor({ color: badgeColor });
} catch {}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") clearTabBadge(tabId);
});

onBadgeTurnedOff(() => {
  void (async () => {
    for (const tab of await chrome.tabs.query({}))
      if (tab.id !== undefined) clearTabBadge(tab.id);
  })();
});

const projectReaderSender = (sender: chrome.runtime.MessageSender) => ({
  ...(sender.frameId === undefined ? {} : { frameId: sender.frameId }),
  ...(sender.url === undefined ? {} : { url: sender.url }),
});

chrome.runtime.onMessage.addListener(
  (message: unknown, sender, sendResponse) => {
    if (isReaderRequest(message)) {
      void (async () => {
        const response = await handleReaderRequest(
          message,
          projectReaderSender(sender),
          await getInstanceUrl(),
        );
        sendResponse(response);
      })();
      return true;
    }

    if (isListFeedsMessage(message)) {
      void storeFoundFeeds(message.feedsData);

      const tabId = sender.tab?.id;
      if (tabId !== undefined)
        void readSettings().then((settings) =>
          setTabBadge(tabId, settings.showBadge ? message.feedsData.length : 0),
        );

      menuSync?.show(message.feedsData);
    }

    if (isVisibilityLostMessage(message)) {
      void forgetFoundFeeds();
      if (sender.tab?.id !== undefined) clearTabBadge(sender.tab.id);
      menuSync?.clear();
    }

    return false;
  },
);

chrome.action.onClicked.addListener(() => {
  void openTarget("dashboard");
});
