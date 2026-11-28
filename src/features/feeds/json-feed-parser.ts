import { parseFeedDate } from "#features/feeds/feed-date.ts";
import type {
  FeedItemMedia,
  FeedMapperInput,
} from "#features/feeds/feed-mapper.ts";
import { asHtmlText } from "#features/feeds/plain-text.ts";

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;

const asString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const stringField = (value: unknown, key: string): string | null =>
  asString(field(value, key));

const dateField = (value: unknown, key: string): Date | null => {
  const text = field(value, key);
  return typeof text === "string" ? parseFeedDate(text) : null;
};

function itemAuthors(item: unknown, feedAuthors: unknown) {
  const authors = field(item, "authors");
  const author = field(item, "author");
  let list: unknown[] = [];
  if (Array.isArray(authors)) list = authors;
  else if (author) list = [author];
  else if (Array.isArray(feedAuthors)) list = feedAuthors;
  return list.map((entry) => ({ name: stringField(entry, "name") }));
}

function itemMedia(item: unknown): FeedItemMedia[] {
  const attachments = field(item, "attachments");
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((attachment: unknown) => {
    const url = stringField(attachment, "url");
    if (!url) return [];
    const mimeType =
      stringField(attachment, "mime_type")?.toLowerCase() ?? null;
    return [
      {
        image: null,
        mimeType,
        title: stringField(attachment, "title"),
        type: mimeType?.split("/")[0] ?? null,
        url,
      },
    ];
  });
}

function websubHubUrl(hubs: unknown): string | undefined {
  if (!Array.isArray(hubs)) return undefined;
  const wellFormed = hubs.every(
    (hub: unknown) =>
      typeof field(hub, "type") === "string" &&
      typeof field(hub, "url") === "string",
  );
  if (!wellFormed) return undefined;
  const hub: unknown = hubs.find(
    (entry: unknown) => field(entry, "type") === "WebSub",
  );
  return stringField(hub, "url") ?? undefined;
}

export function parseJsonFeed(
  text: string,
): FeedMapperInput & { websubHubUrl: string | undefined } {
  const feed: unknown = JSON.parse(text);
  const items = field(feed, "items");
  if (!Array.isArray(items)) {
    throw new Error("The JSON document could not be parsed as a feed");
  }
  const feedAuthors = field(feed, "authors");

  return {
    description: stringField(feed, "description"),
    items: items.map((item: unknown) => ({
      authors: itemAuthors(item, feedAuthors),
      content:
        stringField(item, "content_html") ??
        asHtmlText(stringField(item, "content_text")),
      description: asHtmlText(stringField(item, "summary")),
      id: stringField(item, "id"),
      media: itemMedia(item),
      published: dateField(item, "date_published"),
      title: stringField(item, "title"),
      updated: dateField(item, "date_modified"),
      url: stringField(item, "url"),
    })),
    title: stringField(feed, "title"),
    url: stringField(feed, "home_page_url") ?? stringField(feed, "feed_url"),
    websubHubUrl: websubHubUrl(field(feed, "hubs")),
  };
}
