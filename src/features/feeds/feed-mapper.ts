import { type } from "arktype";
import type { Enclosure } from "#shared/contracts/responses.ts";
import { safeHttpUrl } from "#shared/util/safe-url.ts";
import {
  capAlertSchema,
  isCapAlertCurrent,
  renderCapAlert,
} from "#features/feeds/cap-entry.ts";
import { stripHtmlTags } from "#features/feeds/plain-text.ts";

const feedItemFields = {
  authors: type({ name: "string | null" }).array(),
  "cap?": capAlertSchema,
  content: "string | null",
  description: "string | null",
  "guidBody?": "string",
  id: "string | null",
  "language?": "string",
  "media?": type({
    image: "string | null",
    mimeType: "string | null",
    title: "string | null",
    type: "string | null",
    url: "string",
  }).array(),
  title: "string | null",
  url: "string | null",
} as const;

export const parsedFeedSchema = type({
  description: "string | null",
  items: type({
    ...feedItemFields,
    published: "Date | null",
    updated: "Date | null",
  }).array(),
  title: "string | null",
  url: "string | null",
});
export const parsedFeedWireSchema = type({
  description: "string | null",
  items: type({
    ...feedItemFields,
    published: "number | null",
    updated: "number | null",
  }).array(),
  title: "string | null",
  url: "string | null",
}).onDeepUndeclaredKey("reject");

export type FeedMapperInput = typeof parsedFeedSchema.infer;
export type FeedMapperItem = FeedMapperInput["items"][number];
export type FeedItemMedia = NonNullable<FeedMapperItem["media"]>[number];

export type FeedArticle = {
  author: string;
  content: string;
  contentBaseUrl?: string;
  enclosures: Enclosure[];
  expiresAt?: number;
  guid: string;
  publishedAt: Date;
  title: string;
  updatedAt: Date | null;
  url: string;
};

export type FeedPreview = {
  articles: FeedArticle[];
  description: string | undefined;
  feedUrl: string;
  freshUntil?: number | null;
  link: string | undefined;
  title: string;
  truncated?: boolean;
  feed?: FeedMapperInput;
  finalUrl?: string;
};

type MapOptions = { baseUrl?: string | undefined; now?: number };

const baseArticleGuid = (
  item: FeedMapperItem,
  parsedFeed: FeedMapperInput,
  sourceUrl: string,
): string => {
  if (item.id) return item.id;
  if (item.url && item.title) return `${item.url}_${item.title}`;
  const hashInput = [
    ...(item.guidBody === undefined
      ? [item.content, item.description]
      : [item.guidBody]),
    item.title,
    parsedFeed.title,
    parsedFeed.url,
    sourceUrl,
  ]
    .filter(Boolean)
    .join("_");
  return Bun.hash(hashInput).toString(36);
};

const generateArticleGuid = (
  item: FeedMapperItem,
  parsedFeed: FeedMapperInput,
  sourceUrl: string,
): string => {
  const guid = baseArticleGuid(item, parsedFeed, sourceUrl);
  if (item.language === undefined) return guid;
  const entry = Bun.hash([item.language, item.url, item.title].join("\n"));
  return `${guid}#${entry.toString(36)}`;
};

export const feedHomeUrl = (
  parsedFeed: FeedMapperInput,
  baseUrl: string,
): string | undefined =>
  safeHttpUrl(parsedFeed.url ?? "", baseUrl) || undefined;

const itemBody = (item: FeedMapperItem): string =>
  (item.cap ? renderCapAlert(item.cap) : "") +
  (item.content ?? item.description ?? "");

const maxEnclosures = 20;
const isPlayableMedium = (
  value: null | string,
): value is "audio" | "image" | "video" =>
  value === "audio" || value === "image" || value === "video";

const mapEnclosures = (
  items: readonly FeedItemMedia[],
  baseUrl: string,
): Enclosure[] => {
  const enclosures: Enclosure[] = [];
  for (const item of items) {
    const url = safeHttpUrl(item.url, baseUrl);
    if (!url) continue;
    enclosures.push({
      medium: isPlayableMedium(item.type) ? item.type : "other",
      mimeType: item.mimeType,
      thumbnail: safeHttpUrl(item.image ?? "", baseUrl) || null,
      title: item.title,
      url,
    });
    if (enclosures.length === maxEnclosures) break;
  }
  return enclosures;
};

type MapContext = {
  fallbackLabel: string;
  homepage: string;
  now: number;
  parsedFeed: FeedMapperInput;
  sourceUrl: string;
};

const mapContext = (
  parsedFeed: FeedMapperInput,
  sourceUrl: string,
  baseUrl: string,
  now: number,
): MapContext => {
  const fallbackBase = safeHttpUrl(baseUrl, sourceUrl) || sourceUrl;
  return {
    fallbackLabel: parsedFeed.title ?? parsedFeed.url ?? sourceUrl,
    homepage: safeHttpUrl(parsedFeed.url ?? "", fallbackBase) || fallbackBase,
    now,
    parsedFeed,
    sourceUrl,
  };
};

const mapFeedItem = (
  item: FeedMapperItem,
  context: MapContext,
  body = itemBody(item),
): FeedArticle => {
  const { fallbackLabel, homepage } = context;
  const url = safeHttpUrl(item.url ?? "", homepage);
  const linkBase = url || homepage;
  const rawAuthor = item.authors[0]?.name;
  const expiresAt = item.cap ? Date.parse(item.cap.expires) : Number.NaN;
  const updatedAt = item.updated ?? item.published;
  const article: FeedArticle = {
    author: (rawAuthor ? stripHtmlTags(rawAuthor) : "") || fallbackLabel,
    content: body,
    contentBaseUrl: linkBase,
    enclosures: item.media ? mapEnclosures(item.media, linkBase) : [],
    guid: generateArticleGuid(item, context.parsedFeed, context.sourceUrl),
    publishedAt: new Date(item.published ?? item.updated ?? context.now),
    title: item.title ?? fallbackLabel,
    updatedAt: updatedAt ? new Date(updatedAt) : null,
    url,
  };
  if (!Number.isNaN(expiresAt)) article.expiresAt = expiresAt;
  return article;
};

export const mapFeedItemToArticle = (
  item: FeedMapperItem,
  parsedFeed: FeedMapperInput,
  sourceUrl: string,
  { baseUrl = sourceUrl, now = Date.now() }: MapOptions = {},
): FeedArticle =>
  mapFeedItem(item, mapContext(parsedFeed, sourceUrl, baseUrl, now));

export const previewArticleLimit = 50;
export const previewContentBytesLimit = 512 * 1024;

export const mapFeedToArticles = (
  parsedFeed: FeedMapperInput,
  sourceUrl: string,
  {
    baseUrl = sourceUrl,
    items = parsedFeed.items,
    now = Date.now(),
  }: MapOptions & { items?: readonly FeedMapperItem[] } = {},
): FeedArticle[] => {
  const context = mapContext(parsedFeed, sourceUrl, baseUrl, now);
  return items
    .filter(
      (item) => item.cap === undefined || isCapAlertCurrent(item.cap, now),
    )
    .map((item) => mapFeedItem(item, context));
};

export const mapFeedToPreview = (
  parsedFeed: FeedMapperInput,
  sourceUrl: string,
  { baseUrl = sourceUrl, now = Date.now() }: MapOptions = {},
): FeedPreview => {
  const context = mapContext(parsedFeed, sourceUrl, baseUrl, now);
  const articles: FeedArticle[] = [];
  let bytes = 0;
  let truncated = false;
  for (const item of parsedFeed.items) {
    if (item.cap !== undefined && !isCapAlertCurrent(item.cap, now)) continue;
    if (articles.length === previewArticleLimit) {
      truncated = true;
      break;
    }
    const body = itemBody(item);
    bytes += Buffer.byteLength(body);
    if (articles.length > 0 && bytes > previewContentBytesLimit) {
      truncated = true;
      break;
    }
    articles.push(mapFeedItem(item, context, body));
  }
  const preview: FeedPreview = {
    articles,
    description: parsedFeed.description ?? undefined,
    feedUrl: sourceUrl,
    link: feedHomeUrl(parsedFeed, baseUrl),
    title: context.fallbackLabel,
    truncated,
  };
  if (truncated) {
    preview.feed = parsedFeed;
    preview.finalUrl = baseUrl;
  }
  return preview;
};
