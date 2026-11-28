import type { ScannerPage } from "#shared/scanners/scanner-page.ts";
import type { FeedData } from "#shared/scanners/feed-data-type.ts";

type Scanner = (currentUrl: URL, page: ScannerPage) => FeedData[];

const hostIs = (url: URL, domain: string): boolean =>
  url.hostname === domain || url.hostname.endsWith(`.${domain}`);

const scanXml: Scanner = (currentUrl, page) => {
  const isRss1 =
    (page.rootName === "rdf" || page.rootName === "rdf:rdf") &&
    (page.rootXmlns?.includes("rss") ?? false);

  return ["channel", "feed", "rss"].includes(page.rootName) || isRss1
    ? [{ title: "This feed", url: currentUrl.href }]
    : [];
};

const scanHead: Scanner = (_currentUrl, page) => {
  const feeds: FeedData[] = [];
  for (const feed of page.feedLinks) {
    const resolvedUrl = feed.href && URL.parse(feed.href, page.baseUrl)?.href;
    if (resolvedUrl)
      feeds.push({ title: feed.title ?? resolvedUrl, url: resolvedUrl });
  }
  return feeds;
};

const scanBitchute: Scanner = (currentUrl, page) => {
  if (!hostIs(currentUrl, "bitchute.com")) return [];
  if (page.bitchuteChannelName === undefined) return [];
  return [
    {
      title: `Channel feed for ${page.bitchuteChannelName}`,
      url: `https://www.bitchute.com/feeds/rss/channel/${page.bitchuteChannelName}`,
    },
  ];
};

const githubSitePaths = new Set([
  "about",
  "account",
  "apps",
  "blog",
  "business",
  "codespaces",
  "collections",
  "contact",
  "copilot",
  "customer-stories",
  "dashboard",
  "enterprise",
  "events",
  "explore",
  "features",
  "issues",
  "join",
  "login",
  "logout",
  "marketplace",
  "new",
  "notifications",
  "organizations",
  "orgs",
  "password_reset",
  "pricing",
  "pulls",
  "readme",
  "search",
  "security",
  "sessions",
  "settings",
  "signup",
  "site",
  "solutions",
  "sponsors",
  "topics",
  "trending",
  "users",
]);

const scanGithub: Scanner = (currentUrl) => {
  if (
    currentUrl.hostname !== "github.com" ||
    (currentUrl.protocol !== "https:" && currentUrl.protocol !== "http:")
  ) {
    return [];
  }
  const [, owner, repository] = currentUrl.pathname.split("/");
  if (
    !owner ||
    !repository ||
    githubSitePaths.has(owner.toLowerCase()) ||
    !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu.test(owner) ||
    !/^[\w.-]{1,100}$/u.test(repository)
  ) {
    return [];
  }
  const repoName = `${owner}/${repository}`;
  return [
    {
      title: `${repoName} - Releases`,
      url: `https://github.com/${repoName}/releases.atom`,
    },
  ];
};

const scanHiverss: Scanner = (currentUrl) => {
  if (!hostIs(currentUrl, "steemit.com") && !hostIs(currentUrl, "hive.blog")) {
    return [];
  }
  if (currentUrl.pathname === "/") return [];
  return [
    {
      title: "Channel feed",
      url: `https://www.hiverss.com${currentUrl.pathname}/feed`,
    },
  ];
};

const scanOdysee: Scanner = (currentUrl) => {
  if (!hostIs(currentUrl, "odysee.com")) return [];
  const channelName = /@(.+?):/u.exec(currentUrl.href)?.[1];
  if (channelName === undefined) return [];
  return [
    {
      title: "Channel feed",
      url: `https://lbryfeed.melroy.org/channel/${channelName}`,
    },
  ];
};

const scanVimeo: Scanner = (currentUrl, page) => {
  if (!hostIs(currentUrl, "vimeo.com")) return [];
  const channelNameFromUrl = /vimeo\.com\/(.+)/u.exec(currentUrl.href)?.[1];
  const channelName = /^[A-Za-z]+$/u.test(channelNameFromUrl ?? "")
    ? channelNameFromUrl
    : page.vimeoChannelHref?.replace("/", "");
  if (!channelName) return [];
  return [
    {
      title: "Channel feed",
      url: `https://vimeo.com/${channelName}/videos/rss/`,
    },
  ];
};

const youtubeFeedQueries = [
  { pattern: /c\/(.+)/u, query: "user", title: "User feed" },
  { pattern: /channel\/(.+)/u, query: "channel_id", title: "Channel feed" },
  {
    pattern: /list=([\w-]+)/u,
    query: "playlist_id",
    title: "Current playlist feed",
  },
] as const;

const findYoutubeFeeds = (address: string, page: ScannerPage): FeedData[] => {
  const youtubeFeeds: FeedData[] = [];
  for (const { pattern, query, title } of youtubeFeedQueries) {
    const match = pattern.exec(address);
    if (match) {
      youtubeFeeds.push({
        title,
        url: `https://www.youtube.com/feeds/videos.xml?${query}=${match[1]}`,
      });
    }
  }
  if (youtubeFeeds.length || !address.includes("watch")) return youtubeFeeds;
  return page.youtubeChannelHref
    ? findYoutubeFeeds(page.youtubeChannelHref, page)
    : youtubeFeeds;
};

const scanYoutube: Scanner = (currentUrl, page) =>
  hostIs(currentUrl, "youtube.com")
    ? findYoutubeFeeds(currentUrl.href, page)
    : [];

const scanGenerator: Scanner = (currentUrl, page) =>
  page.generator?.includes("WordPress")
    ? [{ title: "Wordpress Feed", url: `${currentUrl.origin}/feed` }]
    : [];

const feedUrlPatterns = [
  /\/(rss|feed|atom|feeds)\/?$/iu,
  /\.(rss|xml|atom)$/iu,
  /feeds?\/(rss|atom)/iu,
  /\/syndication\/?$/iu,
] as const;

const scanLinkFeed: Scanner = (currentUrl, page) => {
  const feeds: FeedData[] = [];
  for (const anchor of page.anchors) {
    const feedUrl = anchor.href && URL.parse(anchor.href, page.baseUrl);
    if (!feedUrl || feedUrl.hostname !== currentUrl.hostname) continue;
    if (feedUrlPatterns.some((pattern) => pattern.test(feedUrl.pathname))) {
      feeds.push({
        title: anchor.text.trim() || "Untitled Feed",
        url: feedUrl.href,
      });
    }
  }
  return feeds;
};

const scanMicroformats: Scanner = (currentUrl, page) =>
  page.hasMicroformatEntries
    ? [{ title: "This page (h-entry)", url: currentUrl.href }]
    : [];

const scanners = [
  scanXml,
  scanHead,
  scanBitchute,
  scanGithub,
  scanHiverss,
  scanOdysee,
  scanVimeo,
  scanYoutube,
  scanGenerator,
  scanLinkFeed,
  scanMicroformats,
];

export const scanPage = (address: string, page: ScannerPage): FeedData[] => {
  const feedDataList: FeedData[] = [];
  const addressUrl = new URL(address);
  const seenUrls = new Set<string>();

  for (const scanner of scanners) {
    for (const feedData of scanner(addressUrl, page)) {
      const url = new URL(feedData.url, address).href;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      feedDataList.push({ title: feedData.title, url });
    }
  }

  return feedDataList;
};

export const openRssSuggestion = (address: string): FeedData => ({
  title: "Attempt to use OpenRSS",
  url: `https://openrss.org/${address.replace(/^https?:\/\//, "")}`,
});
