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
const escapeText = (text: string): string =>
  text.replaceAll(/[&<>]/g, (char) => escapes[char]!);
const escapeAttr = (value: string): string =>
  value.replaceAll(/[&<>"]/g, (char) => escapes[char]!);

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
  let width: number | undefined;
  let height: number | undefined;
  let density: number | undefined;
  for (const descriptor of descriptors) {
    const kind = descriptor.at(-1);
    const value = descriptor.slice(0, -1);
    if (kind === "x" && floatingPoint.test(value)) {
      const parsed = Number.parseFloat(value);
      if (width !== undefined || height !== undefined) return null;
      if (density !== undefined || parsed < 0) return null;
      density = parsed;
      continue;
    }
    if ((kind !== "w" && kind !== "h") || !nonNegativeInteger.test(value)) {
      return null;
    }
    const parsed = Number.parseInt(value, 10);
    if (density !== undefined || parsed === 0) return null;
    if (kind === "w" ? width !== undefined : height !== undefined) return null;
    if (kind === "w") width = parsed;
    else height = parsed;
  }
  if (!rawUrl) return null;
  const url =
    baseUrl === undefined
      ? rawUrl
      : (resolveAgainst(rawUrl, baseUrl) ?? rawUrl);
  if (isNaughtyHref(url)) return null;
  return (
    url +
    (width ? ` ${width}w` : "") +
    (height ? ` ${height}h` : "") +
    (density ? ` ${density}x` : "")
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
  for (const [attr, value] of Object.entries(attribs)) {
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
  const sanitizeStack: string[] = [];
  const skipStack: boolean[] = [];
  let skipText = false;
  let skipTextDepth = 0;

  const ontext = (text: string): void => {
    if (skipText) return;
    if (
      sanitizeStack.at(-1) === "iframe" &&
      iframeFallbackDepth < maxIframeFallbackDepth
    ) {
      result += sanitizeHtmlInput(text, iframeFallbackDepth + 1);
      return;
    }
    result += escapeText(text);
  };

  const onopentag = (name: string, attribs: Record<string, string>): void => {
    if (skipText) {
      skipTextDepth++;
      return;
    }
    sanitizeStack.push(name);
    if (!allowedTags.has(name)) {
      skipStack.push(true);
      if (nonTextTags.has(name)) {
        skipText = true;
        skipTextDepth = 1;
      }
      return;
    }
    skipStack.push(false);
    result += `<${name}`;
    const allowedAttributes = allowedAttributesByTag[name];
    if (allowedAttributes !== undefined) {
      const kept: Record<string, string> =
        name === "img" ? { decoding: "async", loading: "lazy" } : {};
      for (const [attr, value] of Object.entries(attribs)) {
        if (allowedAttributes.has(attr)) kept[attr] = value;
      }
      result += emitSanitizedAttributes(name, kept, baseUrl);
    }
    result += selfClosingTags.has(name) ? " />" : ">";
  };

  const onclosetag = (name: string): void => {
    if (skipText) {
      skipTextDepth--;
      if (skipTextDepth > 0) return;
      skipText = false;
    }
    if (sanitizeStack.at(-1) !== name) return;
    sanitizeStack.pop();
    const skipped = skipStack.pop();
    if (skipped || selfClosingTags.has(name)) return;
    result += `</${name}>`;
  };

  new Parser({ onclosetag, onopentag, ontext }).end(html);
  return result;
};

export const sanitizerVersion = 1;

export const extractArticle = (
  content: null | string | undefined,
  baseUrl?: string,
): string => (content ? sanitizeHtmlInput(content, 0, baseUrl) : "");
