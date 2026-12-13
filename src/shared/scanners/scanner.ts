import type { ScannerPage } from "#shared/scanners/scanner-page.ts";
import type { FeedData } from "#shared/scanners/feed-data-type.ts";

type Scanner = (currentUrl: URL, page: ScannerPage) => FeedData[];

const hostIs = (url: URL, domain: string): boolean =>
  url.hostname === domain || url.hostname.endsWith(`.${domain}`);

const channelFeed = (url: string): FeedData[] => [
  { title: "Channel feed", url },
];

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
  return channelFeed(`https://www.hiverss.com${currentUrl.pathname}/feed`);
};

const scanOdysee: Scanner = (currentUrl) => {
  if (!hostIs(currentUrl, "odysee.com")) return [];
  const channelName = /@(.+?):/u.exec(currentUrl.href)?.[1];
  if (channelName === undefined) return [];
  return channelFeed(`https://lbryfeed.melroy.org/channel/${channelName}`);
};

const scanVimeo: Scanner = (currentUrl, page) => {
  if (!hostIs(currentUrl, "vimeo.com")) return [];
  const channelNameFromUrl = /vimeo\.com\/(.+)/u.exec(currentUrl.href)?.[1];
  const channelName = /^[A-Za-z]+$/u.test(channelNameFromUrl ?? "")
    ? channelNameFromUrl
    : page.vimeoChannelHref?.replace("/", "");
  if (!channelName) return [];
  return channelFeed(`https://vimeo.com/${channelName}/videos/rss/`);
};

const youtubeFeed = (title: string, query: string, id: string): FeedData => ({
  title,
  url: `https://www.youtube.com/feeds/videos.xml?${query}=${id}`,
});

const youtubeChannelPlaylists = [
  { prefix: "UULF", title: "Channel videos without Shorts" },
  { prefix: "UUSH", title: "Channel Shorts" },
  { prefix: "UULV", title: "Channel live streams" },
] as const;

const youtubeChannelFeeds = (channelId: string): FeedData[] => {
  const feeds = [youtubeFeed("Channel feed", "channel_id", channelId)];
  if (!/^UC[\w-]{22}$/u.test(channelId)) return feeds;
  for (const { prefix, title } of youtubeChannelPlaylists) {
    feeds.push(youtubeFeed(title, "playlist_id", prefix + channelId.slice(2)));
  }
  return feeds;
};

const findYoutubeFeeds = (address: string, page: ScannerPage): FeedData[] => {
  const youtubeFeeds: FeedData[] = [];
  const user = /\/c\/([^/?#]+)/u.exec(address)?.[1];
  if (user) youtubeFeeds.push(youtubeFeed("User feed", "user", user));
  const channelId = /(?:\/channel\/|[?&]channel_id=)([\w-]+)/u.exec(
    address,
  )?.[1];
  if (channelId) youtubeFeeds.push(...youtubeChannelFeeds(channelId));
  const playlistId = /[?&]list=([\w-]+)/u.exec(address)?.[1];
  if (playlistId) {
    youtubeFeeds.push(
      youtubeFeed("Current playlist feed", "playlist_id", playlistId),
    );
  }
  if (youtubeFeeds.length || !address.includes("watch")) return youtubeFeeds;
  return page.youtubeChannelHref
    ? findYoutubeFeeds(page.youtubeChannelHref, page)
    : youtubeFeeds;
};

const scanYoutube: Scanner = (currentUrl, page) => {
  if (!hostIs(currentUrl, "youtube.com")) return [];
  const addresses = [
    currentUrl.href,
    ...page.feedLinks.map(({ href }) => href),
  ];
  return addresses.flatMap((address) => findYoutubeFeeds(address, page));
};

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

const openRssOrigin = "https://openrss.org/";

export const openRssSuggestion = (address: string): FeedData => ({
  title: "Attempt to use OpenRSS",
  url: `${openRssOrigin}${address.replace(/^https?:\/\//, "")}`,
});

export const isOpenRssSuggestion = (url: string): boolean =>
  url.startsWith(openRssOrigin);
