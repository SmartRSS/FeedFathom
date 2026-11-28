import { and, eq, gte, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Static } from "typebox";
import type { articlesRequest } from "#shared/contracts/requests.ts";
import { articles } from "#platform/db/schemas/articles.ts";
import { userArticles } from "#platform/db/schemas/user-articles.ts";

export const subscriptionSeesArticle = (
  articleLastSeen: SQLWrapper,
  subscribedAt: SQLWrapper,
): SQL => gte(articleLastSeen, subscribedAt);

export const userArticleStateJoin = (userId: SQLWrapper | number) =>
  and(
    eq(userArticles.userId, userId),
    eq(userArticles.sourceId, articles.sourceId),
    eq(userArticles.guid, articles.guid),
  );

export const unreadCondition = sql`(
    ${userArticles.userId} IS NULL
    OR (
      ${userArticles.deletedAt} IS NULL
      AND (
        ${userArticles.readAt} IS NULL
        OR ${articles.updatedAt} > ${userArticles.readAt}
      )
    )
  )`;

export const readCondition = sql`(
    ${userArticles.userId} IS NOT NULL
    AND ${userArticles.deletedAt} IS NULL
    AND ${userArticles.readAt} IS NOT NULL
    AND (
      ${articles.updatedAt} IS NULL
      OR ${articles.updatedAt} <= ${userArticles.readAt}
    )
  )`;

export type ArticleFilter = NonNullable<
  Static<typeof articlesRequest>["filter"]
>;

export const articleFilterCondition = (filter: ArticleFilter): SQL => {
  if (filter === "unread") return unreadCondition;
  if (filter === "read") return readCondition;
  return sql`(${userArticles.userId} IS NULL OR ${userArticles.deletedAt} IS NULL)`;
};
