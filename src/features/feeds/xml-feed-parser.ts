import {
  type CapAlert,
  buildCapAlert,
  isCapNamespace,
} from "#features/feeds/cap-entry.ts";
import { parseFeedDate } from "#features/feeds/feed-date.ts";
import type {
  FeedItemMedia,
  FeedMapperInput,
  FeedMapperItem,
} from "#features/feeds/feed-mapper.ts";
import {
  asHtmlText,
  decodeHtmlReferences,
  hasHtmlTag,
  stripHtmlTags,
} from "#features/feeds/plain-text.ts";

type XmlAttributes = Record<string, string>;

type XmlElementNode = {
  attributes?: XmlAttributes;
  children?: readonly unknown[];
  name: string;
};

type Child = { local: string; node: XmlElementNode; prefix: string };

type ParsedAuthor = {
  email: string | null;
  name: string | null;
  url: string | null;
};

type ParsedMediaItem = FeedItemMedia & { length: number | null };

type ParsedFeedItem = Omit<FeedMapperItem, "authors" | "media"> & {
  authors: ParsedAuthor[];
  media: ParsedMediaItem[];
};

export type ParsedXmlFeed = Omit<FeedMapperInput, "items"> & {
  authors: ParsedAuthor[];
  items: ParsedFeedItem[];
};

type XmlContext = {
  baseUrl: string | null;
  inCapScope: boolean;
  namespaces: ReadonlyMap<string, string> | null;
};

type FeedScope = {
  authors: ParsedAuthor[];
  language: () => string | null;
  url: string | null;
};

const groupClosers: Readonly<Record<string, string>> = {
  "(": ")",
  "<": ">",
  "[": "]",
};
const mrssUris = new Set([
  "http://search.yahoo.com/mrss/",
  "https://search.yahoo.com/mrss/",
]);
const itunesNs = "http://www.itunes.com/dtds/podcast-1.0.dtd";
const languagePrefix = "language=";

const isElementNode = (node: unknown): node is XmlElementNode =>
  typeof node === "object" &&
  node !== null &&
  "name" in node &&
  typeof node.name === "string";

const splitName = (node: XmlElementNode): Child => {
  const lower = node.name.toLowerCase();
  const colon = lower.indexOf(":");
  return {
    local: lower.slice(colon + 1),
    node,
    prefix: colon === -1 ? "" : lower.slice(0, colon),
  };
};

const elementChildren = (node: XmlElementNode): Child[] =>
  (node.children ?? []).filter(isElementNode).map(splitName);

const childrenByName = (node: XmlElementNode): Map<string, Child[]> => {
  const byName = new Map<string, Child[]>();
  for (const child of elementChildren(node)) {
    const list = byName.get(child.local);
    if (list) list.push(child);
    else byName.set(child.local, [child]);
  }
  return byName;
};

const nonEmpty = (value: string | undefined): string | null =>
  value === undefined || value === "" ? null : value;

const getAttr = (
  attrs: XmlAttributes | undefined,
  lowerName: string,
): string | null => {
  if (!attrs) return null;
  if (Object.hasOwn(attrs, lowerName)) return nonEmpty(attrs[lowerName]);
  let matched: string | null = null;
  for (const [key, value] of Object.entries(attrs)) {
    if (key.toLowerCase() === lowerName) matched = nonEmpty(value);
  }
  return matched;
};

const resolveUrl = (url: string, baseUrl: string | null): string => {
  const resolved = baseUrl ? URL.parse(url, baseUrl)?.href : undefined;
  return resolved ?? url;
};

const getAttrAsUrl = (
  attrs: XmlAttributes | undefined,
  lowerName: string,
  baseUrl: string | null,
): string | null => {
  const value = getAttr(attrs, lowerName);
  return value ? resolveUrl(value.trim(), baseUrl) : null;
};

const getAttrAsNumber = (
  attrs: XmlAttributes | undefined,
  lowerName: string,
): number | null => {
  const value = getAttr(attrs, lowerName);
  if (!value) return null;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? null : parsed;
};

const childContext = (
  attrs: XmlAttributes | undefined,
  parent: XmlContext,
): XmlContext => {
  if (!attrs) return parent;
  let baseUrl = parent.baseUrl;
  const xmlBase = getAttr(attrs, "xml:base");
  if (xmlBase) {
    baseUrl = parent.baseUrl
      ? (URL.parse(xmlBase, parent.baseUrl)?.href ?? xmlBase)
      : xmlBase;
  }
  let namespaces = parent.namespaces;
  let inCapScope = parent.inCapScope;
  for (const [key, value] of Object.entries(attrs)) {
    const lower = key.toLowerCase();
    if (lower !== "xmlns" && !lower.startsWith("xmlns:")) continue;
    namespaces = new Map([
      ...(namespaces ?? []),
      [lower.slice(6), value.trim()],
    ]);
    if (isCapNamespace(value.trim())) inCapScope = true;
  }
  return { baseUrl, inCapScope, namespaces };
};

const namespaceOf = (child: Child, parentCtx: XmlContext) =>
  childContext(child.node.attributes, parentCtx).namespaces?.get(child.prefix);

const isMediaRss = (child: Child, parentCtx: XmlContext): boolean =>
  mrssUris.has(namespaceOf(child, parentCtx) ?? "");

const textContent = (node: XmlElementNode): string => {
  let out = "";
  for (const child of node.children ?? []) {
    if (typeof child === "string") out += child;
    else if (isElementNode(child)) out += textContent(child);
  }
  return out;
};

const textContentNormalized = (node: XmlElementNode): string => {
  const trimmed = textContent(node).trim();
  return trimmed.includes("&") ? decodeHtmlReferences(trimmed) : trimmed;
};

const textOf = (child: Child | undefined): string =>
  child ? textContentNormalized(child.node) : "";

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const serializeChildren = (children: readonly unknown[] = []): string => {
  let xml = "";
  for (const child of children) {
    if (typeof child === "string") xml += escapeXml(child);
    if (!isElementNode(child)) continue;
    let attributes = "";
    for (const [key, value] of Object.entries(child.attributes ?? {})) {
      attributes += ` ${key}="${escapeXml(value)}"`;
    }
    xml += `<${child.name}${attributes}>${serializeChildren(child.children)}</${child.name}>`;
  }
  return xml;
};

const innerHtml = (node: XmlElementNode): string => {
  const serialized = serializeChildren(node.children).trim();
  return serialized.includes("&")
    ? decodeHtmlReferences(serialized)
    : serialized;
};

const unwrapGrouped = (text: string): string => {
  const closer = groupClosers[text[0] ?? ""];
  return closer !== undefined && text.at(-1) === closer
    ? text.slice(1, -1)
    : text;
};

const parseContactString = (authorString: string): ParsedAuthor | null => {
  if (!authorString.trim()) return null;
  if (!authorString.includes("@") && !authorString.includes("://")) {
    return { email: null, name: unwrapGrouped(authorString), url: null };
  }
  const words = authorString.split(" ").map((originalText) => {
    let text = unwrapGrouped(originalText);
    const lower = text.toLowerCase();
    const isUrl = lower.startsWith("http://") || lower.startsWith("https://");
    const isEmail = !isUrl && text.includes("@");
    if (isEmail) text = text.replace(/^mailto:/i, "");
    return { isEmail, isUrl, text };
  });
  const email = words.find(({ isEmail }) => isEmail)?.text ?? null;
  const url = words.find(({ isUrl }) => isUrl)?.text ?? null;
  let name: string | null = authorString;
  if (email || url) {
    name =
      words
        .filter(({ isEmail, isUrl }) => !isEmail && !isUrl)
        .map(({ text }) => text)
        .join(" ")
        .trim() || null;
  }
  if (name) name = unwrapGrouped(name);
  return { email, name, url };
};

const contactAuthors = (elements: readonly Child[]): ParsedAuthor[] => {
  const authors: ParsedAuthor[] = [];
  for (const element of elements) {
    const contact = parseContactString(textOf(element));
    if (contact !== null) authors.push(contact);
  }
  return authors;
};

const extractAuthorsWithoutMarkup = (
  contributors: readonly Child[],
): ParsedAuthor[] | undefined => {
  const texts = contributors
    .filter(({ node }) => !(node.children ?? []).some(isElementNode))
    .map(textOf);
  if (!texts.some(hasHtmlTag)) return undefined;
  const parsed: ParsedAuthor[] = [];
  for (const text of texts) {
    const contact = parseContactString(stripHtmlTags(text));
    if (contact !== null) parsed.push(contact);
  }
  return parsed;
};

const atomAuthors = (
  authors: readonly Child[],
  parentCtx: XmlContext,
): ParsedAuthor[] => {
  const parsed: ParsedAuthor[] = [];
  for (const { node: author } of authors) {
    const authorCtx = childContext(author.attributes, parentCtx);
    const fields = childrenByName(author);
    const firstValue = (
      local: string,
      read: (child: Child) => string | null,
    ): string | null => {
      for (const child of fields.get(local) ?? []) {
        const value = read(child);
        if (value !== null) return value;
      }
      return null;
    };
    const text = (child: Child) => textOf(child) || null;
    const link = (child: Child) => {
      const ctx = childContext(child.node.attributes, authorCtx);
      return resolveUrl(textContent(child.node).trim(), ctx.baseUrl) || null;
    };
    const name = firstValue("name", text);
    const url = firstValue("uri", link) ?? firstValue("url", link);
    const email = firstValue("email", text);
    const contact =
      name || url || email
        ? { email, name, url }
        : parseContactString(textContentNormalized(author));
    if (contact !== null) parsed.push(contact);
  }
  return parsed;
};

type MrssHostMetadata = {
  description: string | null;
  thumbnail: string | null;
  title: string | null;
};

const readMrssHostMetadata = (
  host: XmlElementNode,
  hostCtx: XmlContext,
): MrssHostMetadata => {
  const children = childrenByName(host);
  const mrssChild = (local: string): Child | undefined => {
    const child = children.get(local)?.[0];
    return child && isMediaRss(child, hostCtx) ? child : undefined;
  };
  const thumbnail = mrssChild("thumbnail");
  return {
    description: textOf(mrssChild("description")) || null,
    thumbnail: thumbnail
      ? getAttrAsUrl(
          thumbnail.node.attributes,
          "url",
          childContext(thumbnail.node.attributes, hostCtx).baseUrl,
        )
      : null,
    title: textOf(mrssChild("title")) || null,
  };
};

const mediaItem = (
  attrs: XmlAttributes | undefined,
  url: string,
  title: string | null,
  medium: string | null = null,
): ParsedMediaItem => {
  const mimeType = getAttr(attrs, "type")?.toLowerCase() ?? null;
  const type =
    medium ?? (mimeType !== null ? (mimeType.split("/")[0] ?? null) : null);
  return {
    image: type === "image" ? url : null,
    length: getAttrAsNumber(attrs, "length"),
    mimeType,
    title,
    type,
    url,
  };
};

const parseMrssItem = (
  content: XmlElementNode,
  parentMeta: MrssHostMetadata,
  parentCtx: XmlContext,
): ParsedMediaItem | null => {
  const attrs = content.attributes;
  const mediaCtx = childContext(attrs, parentCtx);
  const url = getAttrAsUrl(attrs, "url", mediaCtx.baseUrl);
  if (!url) return null;
  const medium = getAttr(attrs, "medium")?.toLowerCase() ?? null;
  const ownMeta = readMrssHostMetadata(content, mediaCtx);
  const media = mediaItem(attrs, url, null, medium);
  media.image = ownMeta.thumbnail ?? parentMeta.thumbnail ?? media.image;
  media.length ??= getAttrAsNumber(attrs, "filesize");
  media.title =
    ownMeta.title ??
    parentMeta.title ??
    ownMeta.description ??
    parentMeta.description;
  return media;
};

const collectMrssMedia = (
  itemNode: XmlElementNode,
  itemCtx: XmlContext,
  contents: readonly Child[],
  groups: readonly Child[],
  out: ParsedMediaItem[],
): void => {
  const add = (
    host: XmlElementNode,
    ctx: XmlContext,
    hostContents: readonly Child[],
  ): void => {
    if (hostContents.length === 0) return;
    const meta = readMrssHostMetadata(host, ctx);
    for (const content of hostContents) {
      const media = parseMrssItem(content.node, meta, ctx);
      if (media) out.push(media);
    }
  };
  add(itemNode, itemCtx, contents);
  for (const group of groups) {
    const ctx = childContext(group.node.attributes, itemCtx);
    const groupContents = elementChildren(group.node).filter(
      (child) => child.local === "content" && isMediaRss(child, ctx),
    );
    add(group.node, ctx, groupContents);
  }
};

const dedupeMedia = (items: ParsedMediaItem[]): ParsedMediaItem[] => {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
};

const findMediaDescription = (
  descriptions: readonly Child[],
  groups: readonly Child[],
  itemCtx: XmlContext,
): string | undefined => {
  const candidates = [...descriptions];
  for (const group of groups) {
    const ctx = childContext(group.node.attributes, itemCtx);
    for (const child of elementChildren(group.node)) {
      if (child.local === "description" && isMediaRss(child, ctx)) {
        candidates.push(child);
      }
    }
  }
  for (const { node } of candidates) {
    const text = textContent(node);
    if (text.trim()) return text;
  }
  return undefined;
};

const readCapFields = (
  entry: XmlElementNode,
  entryCtx: XmlContext,
): CapAlert | undefined => {
  const fields = new Map<string, string>();
  for (const child of elementChildren(entry)) {
    if (!isCapNamespace(namespaceOf(child, entryCtx))) continue;
    if (!fields.has(child.local)) {
      fields.set(child.local, textContent(child.node).trim());
    }
  }
  return buildCapAlert(fields);
};

const languageTerm = (terms: readonly string[]): string | undefined =>
  terms
    .find((term) => term.startsWith(languagePrefix))
    ?.slice(languagePrefix.length);

const extractAtomLanguageCategory = (node: XmlElementNode): string | null => {
  let subjectMatch: string | null = null;
  for (const child of elementChildren(node)) {
    if (child.local === "category") {
      const term = getAttr(child.node.attributes, "term");
      if (term?.startsWith(languagePrefix)) {
        return term.slice(languagePrefix.length);
      }
    } else if (child.local === "subject") {
      subjectMatch ??= languageTerm([textOf(child)]) ?? null;
    }
  }
  return subjectMatch;
};

const hasAnyAtomCategory = (node: XmlElementNode): boolean =>
  elementChildren(node).some(
    (child) =>
      (child.local === "category" &&
        getAttr(child.node.attributes, "term") !== null) ||
      (child.local === "subject" && textOf(child) !== ""),
  );

const isItunes = (child: Child, parentCtx: XmlContext): boolean =>
  child.prefix === "itunes" || namespaceOf(child, parentCtx) === itunesNs;

const collectRssCategoryTerms = (
  node: XmlElementNode,
  nodeCtx: XmlContext,
): string[] => {
  const plain: string[] = [];
  const itunes: string[] = [];
  const subjects: string[] = [];
  for (const child of elementChildren(node)) {
    if (child.local === "subject") {
      if (textOf(child)) subjects.push(textOf(child));
      continue;
    }
    if (child.local !== "category") continue;
    if (!isItunes(child, nodeCtx)) {
      if (textOf(child)) plain.push(textOf(child));
      continue;
    }
    const level1 = getAttr(child.node.attributes, "text");
    if (!level1) continue;
    const level1Ctx = childContext(child.node.attributes, nodeCtx);
    const level2 = elementChildren(child.node)
      .filter((sub) => sub.local === "category" && isItunes(sub, level1Ctx))
      .map((sub) => getAttr(sub.node.attributes, "text"))
      .filter((text) => text !== null);
    if (level2.length === 0) itunes.push(level1);
    for (const text of level2) itunes.push(`${level1}/${text}`);
  }
  return [...plain, ...itunes, ...subjects];
};

const extractCapLanguage = (
  item: XmlElementNode,
  itemCtx: XmlContext,
  isAtom: boolean,
  feed: FeedScope,
): string => {
  const xmlLang = getAttr(item.attributes, "xml:lang");
  if (xmlLang !== null) return xmlLang;
  if (isAtom) {
    const own = extractAtomLanguageCategory(item);
    if (own !== null) return own;
    if (hasAnyAtomCategory(item)) return "";
    return feed.language() ?? "";
  }
  const terms = collectRssCategoryTerms(item, itemCtx);
  if (terms.length > 0) return languageTerm(terms) ?? "";
  return feed.language() ?? "";
};

const rssLinkUrl = (
  links: readonly Child[],
  parentCtx: XmlContext,
): string | null => {
  const link = links.find(({ node }) => textContent(node).trim());
  if (!link) return null;
  const linkCtx = childContext(link.node.attributes, parentCtx);
  return resolveUrl(textContent(link.node).trim(), linkCtx.baseUrl) || null;
};

const atomLinkUrl = (
  links: readonly Child[],
  parentCtx: XmlContext,
): string | null => {
  const withRel = (rel: string | null) =>
    links.find(({ node }) => getAttr(node.attributes, "rel") === rel);
  const hrefOf = ({ node }: Child): string | null =>
    getAttrAsUrl(
      node.attributes,
      "href",
      childContext(node.attributes, parentCtx).baseUrl,
    );
  const alternate = withRel("alternate");
  const noRel = withRel(null);
  let url = alternate ? hrefOf(alternate) : null;
  if (!url && noRel) url = hrefOf(noRel);
  return url;
};

const contributorsOf = (byName: ReadonlyMap<string, Child[]>): Child[] => [
  ...(byName.get("managingeditor") ?? []),
  ...(byName.get("author") ?? []),
  ...(byName.get("creator") ?? []),
];

const parseItem = (
  itemNode: XmlElementNode,
  parentCtx: XmlContext,
  feed: FeedScope,
  isAtom: boolean,
): ParsedFeedItem => {
  const ctx = childContext(itemNode.attributes, parentCtx);
  const byName = childrenByName(itemNode);
  const all = (local: string): Child[] => byName.get(local) ?? [];
  const first = (local: string): Child | undefined => byName.get(local)?.[0];
  const firstDate = (...locals: string[]): Date | null => {
    for (const local of locals) {
      const child = first(local);
      const date = child ? parseFeedDate(textContent(child.node)) : null;
      if (date !== null) return date;
    }
    return null;
  };
  const mrss = (local: string): Child[] =>
    all(local).filter((child) => isMediaRss(child, ctx));
  const mrssDescriptions = mrss("description");
  const mrssGroups = mrss("group");

  let content: string | null = null;
  const contentNode = first("content")?.node;
  const encoded = first("encoded");
  if (!isAtom) {
    content = encoded?.prefix === "content" ? textOf(encoded) || null : null;
  } else if (contentNode) {
    const innerDiv =
      getAttr(contentNode.attributes, "type") === "xhtml"
        ? elementChildren(contentNode).find(({ local }) => local === "div")
        : undefined;
    content = innerDiv
      ? innerHtml(innerDiv.node)
      : textContentNormalized(contentNode) || null;
  }

  let description = textOf(first(isAtom ? "summary" : "description")) || null;
  if (
    content === null &&
    description === null &&
    (mrssDescriptions.length > 0 || mrssGroups.length > 0)
  ) {
    const mediaDescription = asHtmlText(
      findMediaDescription(mrssDescriptions, mrssGroups, ctx),
    );
    if (mediaDescription) description = mediaDescription;
  }

  const published = isAtom
    ? firstDate("published", "issued")
    : firstDate("pubdate", "date");
  const updated =
    (isAtom ? firstDate("modified", "updated") : firstDate("date")) ??
    published;

  let authors = extractAuthorsWithoutMarkup(contributorsOf(byName));
  if (authors === undefined) {
    const own = isAtom
      ? atomAuthors(all("author"), ctx)
      : contactAuthors([...all("author"), ...all("creator")]);
    authors = own.length > 0 ? own : feed.authors;
  }

  const enclosures = isAtom
    ? all("link").filter(
        ({ node }) => getAttr(node.attributes, "rel") === "enclosure",
      )
    : all("enclosure");
  const media: ParsedMediaItem[] = [];
  for (const { node } of enclosures) {
    const attrs = node.attributes;
    const encCtx = childContext(attrs, ctx);
    const url = getAttrAsUrl(attrs, isAtom ? "href" : "url", encCtx.baseUrl);
    if (!url) continue;
    media.push(mediaItem(attrs, url, isAtom ? getAttr(attrs, "title") : null));
  }
  collectMrssMedia(itemNode, ctx, mrss("content"), mrssGroups, media);

  const rawUrl = isAtom
    ? atomLinkUrl(all("link"), ctx)
    : rssLinkUrl(all("link"), ctx);
  const item: ParsedFeedItem = {
    authors,
    content,
    description,
    id: textOf(first(isAtom ? "id" : "guid")) || null,
    media: dedupeMedia(media),
    published,
    title: textOf(first("title")) || null,
    updated,
    url: rawUrl
      ? (URL.parse(rawUrl, feed.url ?? undefined)?.href ?? rawUrl)
      : null,
  };

  if (ctx.inCapScope) {
    item.language = extractCapLanguage(itemNode, ctx, isAtom, feed);
    const cap = readCapFields(itemNode, ctx);
    if (cap !== undefined) item.cap = cap;
  }
  return item;
};

const memo = (compute: () => string | null): (() => string | null) => {
  let cached: string | null | undefined;
  return () => {
    if (cached === undefined) cached = compute();
    return cached;
  };
};

const parseRssFeed = (
  root: XmlElementNode,
  rootCtx: XmlContext,
): ParsedXmlFeed => {
  const rootChildren = childrenByName(root);
  const channel = rootChildren.get("channel")?.[0]?.node;
  if (!channel) {
    throw new Error("The RSS feed does not have a channel element");
  }
  const channelCtx = childContext(channel.attributes, rootCtx);
  const byName = childrenByName(channel);
  const contributors = contributorsOf(byName);
  const feed: FeedScope = {
    authors:
      extractAuthorsWithoutMarkup(contributors) ?? contactAuthors(contributors),
    language: memo(
      () => languageTerm(collectRssCategoryTerms(channel, channelCtx)) ?? null,
    ),
    url: rssLinkUrl(byName.get("link") ?? [], channelCtx),
  };
  const items = [
    ...(byName.get("item") ?? []).map(({ node }) =>
      parseItem(node, channelCtx, feed, false),
    ),
    ...(rootChildren.get("item") ?? []).map(({ node }) =>
      parseItem(node, rootCtx, feed, false),
    ),
  ];
  return {
    authors: feed.authors,
    description:
      textOf(byName.get("description")?.[0]) ||
      textOf(byName.get("subtitle")?.[0]) ||
      null,
    items,
    title: textOf(byName.get("title")?.[0]) || null,
    url: feed.url,
  };
};

const parseAtomFeed = (
  root: XmlElementNode,
  rootCtx: XmlContext,
): ParsedXmlFeed => {
  const byName = childrenByName(root);
  const feed: FeedScope = {
    authors:
      extractAuthorsWithoutMarkup(contributorsOf(byName)) ??
      atomAuthors(byName.get("author") ?? [], rootCtx),
    language: memo(() => extractAtomLanguageCategory(root)),
    url: atomLinkUrl(byName.get("link") ?? [], rootCtx),
  };
  return {
    authors: feed.authors,
    description:
      textOf(byName.get("subtitle")?.[0]) ||
      textOf(byName.get("tagline")?.[0]) ||
      null,
    items: (byName.get("entry") ?? []).map(({ node }) =>
      parseItem(node, rootCtx, feed, true),
    ),
    title: textOf(byName.get("title")?.[0]) || null,
    url: feed.url,
  };
};

const parseRoot = (xml: string): XmlElementNode => {
  const root: unknown = Bun.XML.parse(xml, { compact: false });
  if (!isElementNode(root)) {
    throw new Error("The XML document could not be parsed as a feed");
  }
  return root;
};

const collectLinkRels = (
  node: XmlElementNode,
  rels: Map<string, string>,
): void => {
  if (rels.size === 2) return;
  const name = node.name.toLowerCase();
  if (name === "link" || name === "atom:link") {
    const rel = getAttr(node.attributes, "rel")?.toLowerCase();
    const href = getAttr(node.attributes, "href");
    if ((rel === "hub" || rel === "self") && !rels.has(rel) && href) {
      rels.set(rel, href);
    }
  }
  for (const child of node.children ?? []) {
    if (isElementNode(child)) collectLinkRels(child, rels);
  }
};

const feedFromRoot = (root: XmlElementNode): ParsedXmlFeed => {
  const { local } = splitName(root);
  const ctx = childContext(root.attributes, {
    baseUrl: null,
    inCapScope: false,
    namespaces: null,
  });
  if (local === "feed") return parseAtomFeed(root, ctx);
  if (local === "rss" || local === "rdf") return parseRssFeed(root, ctx);
  throw new Error("The XML document could not be parsed as a feed");
};

export const parseXmlFeedTree = (xml: string): ParsedXmlFeed =>
  feedFromRoot(parseRoot(xml));

export const parseXmlFeedTreeWithLinks = (
  xml: string,
): { feed: ParsedXmlFeed; linkRels: Map<string, string> } => {
  const root = parseRoot(xml);
  const linkRels = new Map<string, string>();
  collectLinkRels(root, linkRels);
  return { feed: feedFromRoot(root), linkRels };
};
