import type { OpmlFolder, OpmlNode } from "#features/feeds/opml-types.ts";
import {
  attribute,
  childElements,
  isXmlElement,
  parseXml,
  type XmlElement,
} from "#features/feeds/xml.ts";
import { isWebUrl } from "#shared/validation/address-shape.ts";
import { decodeHtmlReferences } from "#features/feeds/plain-text.ts";

const maximumDepth = 32;
const maximumNodes = 10_000;
const sourceTypes = new Set(["atom", "jsonfeed", "rdf", "rss"]);

export function parseOpml(opml: string): OpmlNode[] {
  const parsed = parseXml(opml);
  const root = parsed["opml"];
  if (!isXmlElement(root)) throw new Error("Invalid OPML document");
  const body = root["body"];
  if (body === undefined) throw new Error("Invalid OPML body");
  if (!isXmlElement(body)) return [];

  const result: OpmlNode[] = [];
  let nodes = 0;
  const visit = (
    outline: XmlElement,
    depth: number,
    target: OpmlNode[],
  ): void => {
    nodes++;
    if (nodes > maximumNodes) throw new Error("OPML contains too many nodes");
    if (depth > maximumDepth) throw new Error("OPML nesting is too deep");

    const title = decodeHtmlReferences(
      attribute(outline, "title") || attribute(outline, "text") || "Unknown",
    );
    const type = attribute(outline, "type").toLowerCase();
    const xmlUrl = attribute(outline, "xmlUrl");

    if (sourceTypes.has(type) || xmlUrl) {
      if (!isWebUrl(xmlUrl)) return;
      const homeUrl = attribute(outline, "htmlUrl");
      target.push({
        homeUrl: isWebUrl(homeUrl) ? homeUrl : new URL(xmlUrl).origin,
        name: title,
        type: "source",
        xmlUrl,
      });
      return;
    }

    const folder: OpmlFolder = { children: [], name: title, type: "folder" };
    target.push(folder);
    for (const child of childElements(outline, "outline")) {
      visit(child, depth + 1, folder.children);
    }
  };
  for (const outline of childElements(body, "outline"))
    visit(outline, 1, result);
  return result;
}
