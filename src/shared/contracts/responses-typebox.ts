import { Type } from "typebox";
import { jsonDatePolicy } from "#shared/validation/typebox-policy.ts";

const exact = { additionalProperties: false } as const;
const jsonDate = jsonDatePolicy;

export const enclosureSchema = Type.Object(
  {
    medium: Type.Union([
      Type.Literal("audio"),
      Type.Literal("image"),
      Type.Literal("other"),
      Type.Literal("video"),
    ]),
    mimeType: Type.Union([Type.String(), Type.Null()]),
    thumbnail: Type.Union([Type.String(), Type.Null()]),
    title: Type.Union([Type.String(), Type.Null()]),
    url: Type.String(),
  },
  exact,
);
export const foundFeedsResponse = Type.Array(
  Type.Object(
    { title: Type.String(), url: Type.String(), websub: Type.Boolean() },
    exact,
  ),
);

const previewArticleResponse = Type.Object(
  {
    author: Type.String(),
    content: Type.String(),
    enclosures: Type.Optional(Type.Array(enclosureSchema)),
    publishedAt: jsonDate,
    title: Type.String(),
    url: Type.String(),
  },
  exact,
);
export const previewResponse = Type.Object(
  {
    articles: Type.Array(previewArticleResponse),
    description: Type.Optional(Type.String()),
    feedUrl: Type.String(),
    link: Type.Optional(Type.String()),
    title: Type.String(),
    truncated: Type.Optional(Type.Boolean()),
  },
  exact,
);

