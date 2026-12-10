import { Parser } from "htmlparser2";

const allowedTags = new Set([
  "a",
  "abbr",
  "address",
  "article",
  "aside",
  "audio",
  "b",
  "bdi",
  "bdo",
  "blockquote",
  "br",
  "caption",
  "cite",
  "code",
  "col",
  "colgroup",
  "data",
  "dd",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "i",
  "img",
  "kbd",
  "li",
  "main",
  "mark",
  "menu",
  "nav",
  "ol",
  "p",
  "picture",
  "pre",
  "q",
  "rb",
  "rp",
  "rt",
  "rtc",
  "ruby",
  "s",
  "samp",
  "section",
  "small",
  "source",
  "span",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
  "var",
  "video",
  "wbr",
]);

const selfClosingTags = new Set(["br", "col", "hr", "img"]);
const nonTextTags = new Set(["option", "script", "style", "textarea", "xmp"]);

const allowedAttributesByTag: Readonly<Record<string, ReadonlySet<string>>> = {
  a: new Set(["href", "name", "rel", "target"]),
  audio: new Set(["controls", "src"]),
  img: new Set([
    "alt",
    "decoding",
    "height",
    "loading",
    "sizes",
    "src",
    "srcset",
    "title",
    "width",
  ]),
  source: new Set(["sizes", "src", "srcset", "type"]),
  video: new Set(["controls", "height", "poster", "src", "width"]),
};

const urlAttributes = new Set(["href", "poster", "src"]);
const allowedSchemes = new Set(["http", "https", "mailto"]);

const maxIframeFallbackDepth = 8;

const escapes: Readonly<Record<string, string>> = {
  '"': "&quot;",
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
};
const textEscapePattern = /[&<>]/;
const attrEscapePattern = /[&<>"]/;
const escapeText = (text: string): string =>
  textEscapePattern.test(text)
    ? text.replaceAll(/[&<>]/g, (char) => escapes[char]!)
    : text;
const escapeAttr = (value: string): string =>
  attrEscapePattern.test(value)
    ? value.replaceAll(/[&<>"]/g, (char) => escapes[char]!)
    : value;

const isNaughtyHref = (href: string): boolean => {
  if (/^(?:https?|mailto):/.test(href)) return false;
  let cleaned = href.replaceAll(/[\x00-\x20]+/g, "");
  let commentStart = cleaned.indexOf("<!--");
  while (commentStart !== -1) {
    const commentEnd = cleaned.indexOf("-->", commentStart + 4);
    if (commentEnd === -1) break;
    cleaned = cleaned.slice(0, commentStart) + cleaned.slice(commentEnd + 3);
    commentStart = cleaned.indexOf("<!--");
  }
  const scheme = /^([a-zA-Z][a-zA-Z0-9.\-+]*):/.exec(cleaned)?.[1];
  return scheme !== undefined && !allowedSchemes.has(scheme.toLowerCase());
};

const srcsetUrl = /[ \t\n\f\r,]*([^ \t\n\f\r]*)[ \t\n\f\r]*/y;
const srcsetDescriptor = /((?:[^ \t\n\f\r,(]|\([^)]*\)?)+)[ \t\n\f\r]*/y;
const nonNegativeInteger = /^\d+$/;
const floatingPoint = /^-?(?:[0-9]+|[0-9]*\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

const srcsetCandidate = (
  rawUrl: string,
  descriptors: readonly string[],
  baseUrl: string | undefined,
): string | null => {
  const found: Partial<Record<"h" | "w" | "x", number>> = {};
  for (const descriptor of descriptors) {
    const kind = descriptor.at(-1);
    const value = descriptor.slice(0, -1);
    if (kind !== "h" && kind !== "w" && kind !== "x") return null;
    const pattern = kind === "x" ? floatingPoint : nonNegativeInteger;
    if (!pattern.test(value) || found[kind] !== undefined) return null;
    if (found.x !== undefined) return null;
    if (kind === "x" && (found.w !== undefined || found.h !== undefined)) {
      return null;
    }
    const parsed =
      kind === "x" ? Number.parseFloat(value) : Number.parseInt(value, 10);
    if (kind === "x" ? parsed < 0 : parsed === 0) return null;
    found[kind] = parsed;
  }
  if (!rawUrl) return null;
  const url =
    baseUrl === undefined
      ? rawUrl
      : (resolveAgainst(rawUrl, baseUrl) ?? rawUrl);
  if (isNaughtyHref(url)) return null;
  return (
    url +
    (found.w ? ` ${found.w}w` : "") +
    (found.h ? ` ${found.h}h` : "") +
    (found.x ? ` ${found.x}x` : "")
  );
};

const sanitizeSrcset = (input: string, baseUrl?: string): string | null => {
  const parts: string[] = [];
  let pos = 0;
  while (pos < input.length) {
    srcsetUrl.lastIndex = pos;
    const url = srcsetUrl.exec(input)![1]!;
    pos = srcsetUrl.lastIndex;
    if (url === "") break;
    const descriptors: string[] = [];
    if (!url.endsWith(",")) {
      while (pos < input.length && input[pos] !== ",") {
        srcsetDescriptor.lastIndex = pos;
        descriptors.push(srcsetDescriptor.exec(input)![1]!);
        pos = srcsetDescriptor.lastIndex;
      }
      pos++;
    }
    const candidate = srcsetCandidate(
      url.replace(/,+$/, ""),
      descriptors,
      baseUrl,
    );
    if (candidate !== null) parts.push(candidate);
  }
  return parts.length > 0 ? parts.join(", ") : null;
};

const resolveAgainst = (value: string, baseUrl: string): null | string => {
  if (!/^[/#?.]/.test(value) && URL.canParse(value)) return value;
  return URL.parse(value, baseUrl)?.href ?? null;
};

const resolveLinks = (
  name: string,
  attribs: Record<string, string>,
  baseUrl: string,
): void => {
  if (name === "a") {
    const href = attribs["href"];
    const resolved = href ? resolveAgainst(href, baseUrl) : null;
    if (resolved === null) return;
    attribs["href"] = resolved;
    attribs["target"] = "_blank";
    return;
  }
  for (const attr of name === "video" ? ["src", "poster"] : ["src"]) {
    const value = attribs[attr];
    const resolved = value ? resolveAgainst(value, baseUrl) : null;
    if (resolved !== null) attribs[attr] = resolved;
  }
};

const emitSanitizedAttributes = (
  name: string,
  attribs: Record<string, string>,
  baseUrl: string | undefined,
): string => {
  if (baseUrl !== undefined) resolveLinks(name, attribs, baseUrl);
  if (name === "a") attribs["rel"] = "noopener noreferrer";
  let out = "";
  for (const attr in attribs) {
    if (!Object.hasOwn(attribs, attr)) continue;
    const value = attribs[attr]!;
    if (value === "") {
      if (attr === "alt") out += ' alt=""';
      if (attr === "controls") out += " controls";
      continue;
    }
    if (urlAttributes.has(attr) && isNaughtyHref(value)) continue;
    if (attr !== "srcset") {
      out += ` ${attr}="${escapeAttr(value)}"`;
      continue;
    }
    const srcset = sanitizeSrcset(
      value,
      name === "img" || name === "source" ? baseUrl : undefined,
    );
    if (srcset !== null) out += ` ${attr}="${escapeAttr(srcset)}"`;
  }
  return out;
};

const sanitizeHtmlInput = (
  html: string,
  iframeFallbackDepth: number,
  baseUrl?: string,
): string => {
  let result = "";
  const open: { name: string; skipped: boolean }[] = [];
  let skipTextDepth = 0;

  const ontext = (text: string): void => {
    if (skipTextDepth > 0) return;
    if (
      open.at(-1)?.name === "iframe" &&
      iframeFallbackDepth < maxIframeFallbackDepth
    ) {
      result += sanitizeHtmlInput(text, iframeFallbackDepth + 1);
      return;
    }
    result += escapeText(text);
  };

  const onopentag = (name: string, attribs: Record<string, string>): void => {
    if (skipTextDepth > 0) {
      skipTextDepth++;
      return;
    }
    const allowed = allowedTags.has(name);
    open.push({ name, skipped: !allowed });
    if (!allowed) {
      if (nonTextTags.has(name)) skipTextDepth = 1;
      return;
    }
    result += `<${name}`;
    const allowedAttributes = allowedAttributesByTag[name];
    if (allowedAttributes !== undefined) {
      const kept: Record<string, string> =
        name === "img" ? { decoding: "async", loading: "lazy" } : {};
      for (const attr in attribs) {
        if (Object.hasOwn(attribs, attr) && allowedAttributes.has(attr)) {
          kept[attr] = attribs[attr]!;
        }
      }
      result += emitSanitizedAttributes(name, kept, baseUrl);
    }
    result += selfClosingTags.has(name) ? " />" : ">";
  };

  const onclosetag = (name: string): void => {
    if (skipTextDepth > 0) {
      skipTextDepth--;
      if (skipTextDepth > 0) return;
    }
    const top = open.at(-1);
    if (top?.name !== name) return;
    open.pop();
    if (!top.skipped && !selfClosingTags.has(name)) result += `</${name}>`;
  };

  new Parser({ onclosetag, onopentag, ontext }).end(html);
  return result;
};

export const sanitizerVersion = 1;

export const extractArticle = (
  content: null | string | undefined,
  baseUrl?: string,
): string => (content ? sanitizeHtmlInput(content, 0, baseUrl) : "");
