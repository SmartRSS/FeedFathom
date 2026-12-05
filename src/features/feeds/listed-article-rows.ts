import { type } from "arktype";

const listedArticleRows = type({
  "+": "reject",
  author: "string",
  id: "number.integer",
  publishedAt: "Date",
  read: "boolean",
  revision: "string | null",
  sourceId: "number.integer",
  title: "string",
  url: "string",
}).array();

export const isListedArticleRows = (
  rows: unknown,
): rows is typeof listedArticleRows.infer =>
  listedArticleRows.allows(rows);
