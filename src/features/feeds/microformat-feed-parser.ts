import { mf2 } from "microformats-parser";
import { parseFeedDate } from "#features/feeds/feed-date.ts";
import type {
  FeedMapperInput,
  FeedMapperItem,
} from "#features/feeds/feed-mapper.ts";

type MicroformatRoot = ReturnType<typeof mf2>["items"][number];
type MicroformatProperty = NonNullable<
  MicroformatRoot["properties"]
>[string][number];

const isRoot = (value: MicroformatProperty): value is MicroformatRoot =>
  typeof value === "object" && value !== null && "properties" in value;

const asText = (value: MicroformatProperty | undefined): string | null => {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "value" in value)
    return typeof value.value === "string" ? value.value : null;
  return null;
};

function entryContent(root: MicroformatRoot): string | null {
  const content = root.properties["content"]?.[0];
  if (!content) return null;
  if (typeof content === "string") return content;
  return "html" in content ? content.html : asText(content);
}

function entryAuthors(root: MicroformatRoot) {
  return (root.properties["author"] ?? []).map((author) => ({
    name: isRoot(author) ? firstText(author, "name") : asText(author),
  }));
}

const firstText = (root: MicroformatRoot, name: string): string | null =>
  asText(root.properties[name]?.[0]);

const firstDate = (root: MicroformatRoot, name: string): Date | null => {
  const text = firstText(root, name);
  return text ? parseFeedDate(text) : null;
};

function mapEntry(root: MicroformatRoot): FeedMapperItem {
  return {
    authors: entryAuthors(root),
    content: entryContent(root),
    description: firstText(root, "summary"),
    id: null,
    published: firstDate(root, "published"),
    title: firstText(root, "name"),
    updated: firstDate(root, "updated"),
    url: firstText(root, "url"),
  };
}

const hasType = (root: MicroformatRoot, type: string): boolean =>
  root.type?.includes(type) ?? false;

export function parseMicroformatFeed(
  html: string,
  baseUrl: string,
): FeedMapperInput {
  const { items } = mf2(html, { baseUrl });
  const feeds = items.filter((item) => hasType(item, "h-feed"));
  const feedEntries = feeds.flatMap((feed) =>
    (feed.children ?? []).filter((child) => hasType(child, "h-entry")),
  );
  const topLevelEntries = items.filter((item) => hasType(item, "h-entry"));
  const entries = [...feedEntries, ...topLevelEntries];
  if (entries.length === 0) {
    throw new Error(
      "The page has no microformats h-entry items to parse as a feed",
    );
  }

  return {
    description: null,
    items: entries.map(mapEntry),
    title: feeds[0] ? firstText(feeds[0], "name") : null,
    url: baseUrl,
  };
}
