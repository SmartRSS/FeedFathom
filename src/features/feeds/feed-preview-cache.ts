import { type } from "arktype";
import { enclosureSchema } from "#shared/contracts/responses.ts";
import {
  type FeedMapperInput,
  type FeedPreview,
  parsedFeedWireSchema,
} from "#features/feeds/feed-mapper.ts";

type PreviewCacheRedis = {
  del(key: string): Promise<number>;
  get(key: string): Promise<null | string>;
  set(
    key: string,
    value: string,
    expiration: "PX",
    milliseconds: number,
  ): Promise<unknown>;
};

const ttlMs = 10 * 60_000;

const previewArticleWireSchema = type({
  author: "string",
  content: "string",
  "contentBaseUrl?": "string",
  "enclosures?": enclosureSchema.array(),
  "expiresAt?": "number",
  guid: "string",
  publishedAt: "number",
  title: "string",
  "updatedAt?": "number | null",
  url: "string",
});
const previewWireSchema = type({
  articles: previewArticleWireSchema.array(),
  "description?": "string",
  "feed?": parsedFeedWireSchema,
  feedUrl: "string",
  "finalUrl?": "string",
  "freshUntil?": "number | null",
  "link?": "string",
  title: "string",
  "truncated?": "boolean",
}).onDeepUndeclaredKey("reject");

type ParsedFeedWire = typeof parsedFeedWireSchema.infer;

const dateOrNull = (time: null | number) =>
  time === null ? null : new Date(time);

const decodeFeed = (value: ParsedFeedWire): FeedMapperInput => ({
  ...value,
  items: value.items.map((item) => ({
    ...item,
    published: dateOrNull(item.published),
    updated: dateOrNull(item.updated),
  })),
});

const encodeFeed = (feed: FeedMapperInput): ParsedFeedWire => ({
  description: feed.description,
  items: feed.items.map((item) => ({
    authors: item.authors.map((author) => ({ name: author.name })),
    ...(item.cap === undefined ? {} : { cap: item.cap }),
    content: item.content,
    description: item.description,
    ...(item.guidBody === undefined ? {} : { guidBody: item.guidBody }),
    id: item.id,
    ...(item.language === undefined ? {} : { language: item.language }),
    ...(item.media === undefined
      ? {}
      : {
          media: item.media.map((media) => ({
            image: media.image,
            mimeType: media.mimeType,
            title: media.title,
            type: media.type,
            url: media.url,
          })),
        }),
    published: item.published?.getTime() ?? null,
    title: item.title,
    updated: item.updated?.getTime() ?? null,
    url: item.url,
  })),
  title: feed.title,
  url: feed.url,
});

const decodePreview = (
  value: unknown,
  expectedUrl: string,
): FeedPreview | undefined => {
  if (!previewWireSchema.allows(value)) return undefined;
  if (value.feedUrl !== expectedUrl) return undefined;

  return {
    articles: value.articles.map(
      ({ enclosures = [], publishedAt, updatedAt, ...article }) => ({
        ...article,
        enclosures,
        publishedAt: new Date(publishedAt),
        updatedAt: dateOrNull(
          updatedAt === undefined ? publishedAt : updatedAt,
        ),
      }),
    ),
    description: value.description,
    feedUrl: value.feedUrl,
    link: value.link,
    title: value.title,
    ...(value.freshUntil === undefined ? {} : { freshUntil: value.freshUntil }),
    ...(value.truncated === undefined ? {} : { truncated: value.truncated }),
    ...(value.feed === undefined ? {} : { feed: decodeFeed(value.feed) }),
    ...(value.finalUrl === undefined ? {} : { finalUrl: value.finalUrl }),
  };
};

export const serializeFeedPreview = ({
  feed,
  ...preview
}: FeedPreview): string =>
  JSON.stringify({
    ...preview,
    ...(feed === undefined ? {} : { feed: encodeFeed(feed) }),
    articles: preview.articles.map((article) => ({
      ...article,
      publishedAt: article.publishedAt.getTime(),
      updatedAt: article.updatedAt?.getTime() ?? null,
    })),
  });

export const deserializeFeedPreview = (
  value: string,
  expectedUrl: string,
): FeedPreview | undefined => {
  try {
    const parsed: unknown = JSON.parse(value);
    return decodePreview(parsed, expectedUrl);
  } catch {
    return undefined;
  }
};

export class FeedPreviewCache {
  constructor(private readonly redis: PreviewCacheRedis) {}

  async get(userId: number, feedUrl: string): Promise<FeedPreview | undefined> {
    const key = this.key(userId, feedUrl);
    try {
      const cached = await this.redis.get(key);
      if (!cached) return undefined;

      const preview = deserializeFeedPreview(cached, feedUrl);
      if (!preview) await this.redis.del(key);
      return preview;
    } catch (error_: unknown) {
      console.error(`Failed to read feed preview for ${feedUrl}:`, error_);
      return undefined;
    }
  }

  async save(
    userId: number,
    feedUrl: string,
    preview: FeedPreview,
  ): Promise<void> {
    try {
      await this.redis.set(
        this.key(userId, feedUrl),
        serializeFeedPreview(preview),
        "PX",
        ttlMs,
      );
    } catch (error_: unknown) {
      console.error(`Failed to store feed preview for ${feedUrl}:`, error_);
    }
  }

  private key(userId: number, feedUrl: string): string {
    const hash = new Bun.CryptoHasher("sha256").update(feedUrl).digest("hex");
    return `feed-preview:${userId}:${hash}`;
  }
}
