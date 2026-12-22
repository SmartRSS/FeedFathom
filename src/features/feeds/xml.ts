import { decodeHTMLStrict } from "entities";

export type XmlElement = Record<string, unknown>;

export const isXmlElement = (value: unknown): value is XmlElement =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const matchAt = (
  pattern: RegExp,
  text: string,
  at: number,
): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

const afterMisc = (xml: string, from: number): number => {
  let at = from;
  for (;;) {
    at += matchAt(/\s*/y, xml, at)?.[0].length ?? 0;
    const close = xml.startsWith("<?", at)
      ? "?>"
      : xml.startsWith("<!--", at)
        ? "-->"
        : undefined;
    if (close === undefined) return at;
    const end = xml.indexOf(close, at + (close === "?>" ? 2 : 4));
    if (end === -1) return at;
    at = end + close.length;
  }
};

const externalDoctype =
  /<!DOCTYPE\b[^[>"']*(?:(?:"[^"]*"|'[^']*')[^[>"']*)*>/iy;

export const rejectXmlEntityDeclarations = (xml: string): void => {
  const at = afterMisc(xml, 0);
  if (
    /^<!DOCTYPE\b/i.test(xml.slice(at, at + 10)) &&
    !matchAt(externalDoctype, xml, at)
  )
    throw new Error("XML entity declarations are not allowed");
};

const rootName = (xml: string): string | undefined => {
  let at = afterMisc(xml, 0);
  const doctype = matchAt(externalDoctype, xml, at);
  if (doctype) at = afterMisc(xml, at + doctype[0].length);
  return matchAt(/<([A-Za-z_][\w.:-]*)/y, xml, at)?.[1];
};
const ampersandPattern =
  /<!\[CDATA\[(?:[\s\S]*?\]\]>|[\s\S]*)|<!--(?:[\s\S]*?-->|[\s\S]*)|&(?!#(?:\d+|x[\da-fA-F]+);|(?:amp|lt|gt|quot|apos);)(?:([A-Za-z][A-Za-z\d]*);)?/g;

export const repairXml = (xml: string): string => {
  let repaired = xmlSafeText(xml.trimStart());
  const root = rootName(repaired);
  const close = root ? repaired.lastIndexOf(`</${root}`) : -1;
  const end = close === -1 ? -1 : repaired.indexOf(">", close);
  if (end !== -1) repaired = repaired.slice(0, end + 1);
  if (!repaired.includes("&")) return repaired;
  return repaired.replaceAll(
    ampersandPattern,
    (match, reference: string | undefined) => {
      if (match.charCodeAt(0) !== 38) return match;
      if (reference === undefined) return "&amp;";
      const decoded = decodeHTMLStrict(match);
      if (decoded === match || /[&<>]/.test(decoded))
        return `&amp;${reference};`;
      return decoded;
    },
  );
};

export const parseRepairingXml = <T>(
  xml: string,
  parse: (xml: string) => T,
): T => {
  try {
    return parse(xml);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    try {
      return parse(repairXml(xml));
    } catch {
      throw error;
    }
  }
};

export const parseXml = (xml: string): XmlElement => {
  rejectXmlEntityDeclarations(xml);
  const parsed: unknown = parseRepairingXml(xml, (text) => Bun.XML.parse(text));
  if (!isXmlElement(parsed)) throw new Error("Invalid XML document");
  return parsed;
};

export const xmlSafeText = (value: string): string =>
  value
    .replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replaceAll(/\p{Surrogate}/gu, "");

export const attribute = (element: XmlElement, name: string): string => {
  const value = element[`@${name}`];
  return typeof value === "string" ? value : "";
};

export const childElements = (
  element: XmlElement,
  name: string,
): XmlElement[] => {
  const children = element[name];
  if (Array.isArray(children)) return children.filter(isXmlElement);
  return isXmlElement(children) ? [children] : [];
};
