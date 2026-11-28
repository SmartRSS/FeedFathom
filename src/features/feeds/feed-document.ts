import { decodeXml } from "#shared/util/decode-body.ts";
import {
  parseRepairingXml,
  rejectXmlEntityDeclarations,
} from "#features/feeds/xml.ts";
import type { FeedMapperInput } from "#features/feeds/feed-mapper.ts";
import { parseJsonFeed } from "#features/feeds/json-feed-parser.ts";
import {
  type ParsedXmlFeed,
  parseXmlFeedTree,
} from "#features/feeds/xml-feed-parser.ts";

const parseXmlDocument = (text: string, collectLinks: boolean) => {
  rejectXmlEntityDeclarations(text);
  return parseRepairingXml(text, (xml) => parseXmlFeedTree(xml, collectLinks));
};

export const parseXmlFeed = (text: string): ParsedXmlFeed =>
  parseXmlDocument(text, false).feed;

const htmlDoctypePattern = /^\s*(?:<!doctype html|<html[\s>])/i;

const feedRootPattern = /^\s*(?:<\?xml[^>]*\?>\s*)?<(?:rss|feed|rdf:RDF)[\s>]/i;

export function feedFormat(
  text: string,
  contentType: string | null,
): "json" | "microformat" | "xml" {
  const head = text.slice(0, 512);
  if (head.trimStart().startsWith("{")) return "json";
  if (feedRootPattern.test(head)) return "xml";
  if (
    (contentType?.toLowerCase().includes("html") ?? false) ||
    htmlDoctypePattern.test(head)
  )
    return "microformat";
  return "xml";
}

export async function parseFeedDocument(
  body: ArrayBuffer,
  contentType: string | null,
  url: string,
  options?: { collectLinks?: boolean },
): Promise<{
  feed: FeedMapperInput;
  linkRels?: ReadonlyMap<string, string>;
  text: string;
  websubHubUrl?: string;
}> {
  const text = decodeXml(new Uint8Array(body), contentType);
  const format = feedFormat(text, contentType);
  if (format === "json") {
    const { websubHubUrl, ...feed } = parseJsonFeed(text);
    return websubHubUrl === undefined
      ? { feed, text }
      : { feed, text, websubHubUrl };
  }
  if (format === "microformat") {
    const { parseMicroformatFeed } =
      await import("#features/feeds/microformat-feed-parser.ts");
    return { feed: parseMicroformatFeed(text, url), text };
  }
  const { feed, linkRels } = parseXmlDocument(
    text,
    options?.collectLinks !== false,
  );
  return linkRels === undefined ? { feed, text } : { feed, linkRels, text };
}
