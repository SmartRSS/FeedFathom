import { SQL } from "bun";
import {
  aliasedTable,
  and,
  DrizzleQueryError,
  eq,
  inArray,
  sql,
} from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { articlePageSize, todayWindowHours } from "#shared/contracts/limits.ts";
import type { Enclosure } from "#shared/contracts/responses.ts";
import { isSnoozed } from "#shared/util/snooze.ts";
import { isListedArticleRows } from "#features/feeds/listed-article-rows.ts";
import {
  articleFilterCondition,
  readCondition,
  subscriptionSeesArticle,
  userArticleStateJoin,
  type ArticleFilter,
} from "#features/feeds/article-read-state.ts";
import type * as schema from "#platform/db/schema.ts";
import { userSources } from "#platform/db/schema.ts";
import { type ArticleInsert, articles } from "#platform/db/schemas/articles.ts";
import { userArticles } from "#platform/db/schemas/user-articles.ts";
import { lastSeenBumpThrottleHours } from "#features/feeds/retention.ts";

const cursorRow = aliasedTable(articles, "cursor_row");

const pageLimitSql = sql.raw(String(articlePageSize));

function readProjection(filter: ArticleFilter) {
  if (filter === "unread") return sql<boolean>`FALSE`;
  if (filter === "read") return sql<boolean>`TRUE`;
  return sql<boolean>`(${readCondition})`;
}

function userArticleAccessJoin(userId: number) {
  return and(
    eq(userSources.userId, userId),
    eq(userSources.sourceId, articles.sourceId),
    subscriptionSeesArticle(articles.lastSeenInFeedAt, userSources.createdAt),
  );
}

type ArticlePayload = Omit<ArticleInsert, "lastSeenInFeedAt">;

type StoredArticle = Pick<
  typeof articles.$inferSelect,
  "author" | "enclosures" | "publishedAt" | "title" | "updatedAt" | "url"
> & { contentHash: string };

const storesNothingNew = (
  payload: ArticlePayload,
  stored: StoredArticle,
): boolean =>
  payload.author === stored.author &&
  payload.title === stored.title &&
  payload.url === stored.url &&
  (!payload.updatedAt ||
    (stored.updatedAt !== null &&
      payload.updatedAt <= stored.updatedAt &&
      payload.publishedAt.getTime() === stored.publishedAt.getTime())) &&
  Bun.deepEquals(payload.enclosures ?? [], stored.enclosures) &&
  new Bun.CryptoHasher("md5").update(payload.content).digest("hex") ===
    stored.contentHash;

const isUnstorableValue = (error: unknown): boolean =>
  error instanceof DrizzleQueryError &&
  error.cause instanceof SQL.PostgresError &&
  /^(?:22|54)/.test(error.cause.errno ?? "");

type StoredRevision = { guid: string; revision: null | string };

async function storeOneByOne(
  payloads: readonly ArticlePayload[],
  store: (payloads: ArticlePayload[]) => Promise<StoredRevision[]>,
): Promise<StoredRevision[]> {
  const written: StoredRevision[] = [];
  for (const payload of payloads) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Sequential writes bound database pressure.
      written.push(...(await store([payload])));
    } catch (error) {
      if (!isUnstorableValue(error)) throw error;
      console.error(
        `Skipped an article of source ${payload.sourceId} that cannot be stored: ${payload.url.slice(0, 200)}`,
        error instanceof Error ? error.cause : error,
      );
    }
  }
  return written;
}

type UserArticleRow = {
  author: string;
  content: string;
  enclosures: Enclosure[];
  guid: string;
  id: number;
  lastSeenInFeedAt: Date;
  publishedAt: Date;
  sanitizedVersion: number;
  sourceId: number;
  title: string;
  updatedAt: Date | null;
  url: string;
};

type ListedArticleRow = {
  author: string;
  id: number;
  publishedAt: Date;
  read: boolean;
  revision: null | string;
  sourceId: number;
  title: string;
  url: string;
};

export class ArticlesDataService {
  constructor(
    private readonly drizzleConnection: BunSQLDatabase<typeof schema> & {
      $client: SQL;
    },
  ) {}

  public async getUserArticle(
    articleId: number,
    userId: number,
  ): Promise<UserArticleRow | undefined> {
    const rows = await this.drizzleConnection.$client<UserArticleRow[]>`
      SELECT
        a.author AS "author",
        a.content AS "content",
        a.enclosures AS "enclosures",
        a.guid AS "guid",
        a.id::double precision AS "id",
        a.last_seen_in_feed_at AS "lastSeenInFeedAt",
        a.published_at AS "publishedAt",
        a.sanitized_version AS "sanitizedVersion",
        a.source_id AS "sourceId",
        a.title AS "title",
        a.updated_at AS "updatedAt",
        a.url AS "url"
      FROM articles a
      INNER JOIN user_sources us
        ON us.user_id = ${userId}
       AND us.source_id = a.source_id
       AND a.last_seen_in_feed_at >= us.created_at
      WHERE a.id = ${articleId}
      LIMIT 1
    `;
    return rows[0];
  }

  public async survivingCursor(
    cursor: number,
    publishedAt: Date,
  ): Promise<number | undefined> {
    const [survivor] = await this.drizzleConnection.$client<{ id: number }[]>`
      SELECT id::double precision AS "id" FROM articles
      WHERE id = ${cursor}
        OR id = (
          SELECT id FROM articles
          WHERE (published_at, id) > (${publishedAt}, ${cursor})
          ORDER BY published_at, id
          LIMIT 1
        )
      ORDER BY id = ${cursor} DESC
      LIMIT 1
    `;
    return survivor?.id;
  }

  public async getUserArticlesForSources(
    sourceIds: number[],
    userId: number,
    cursor?: number,
    filter: ArticleFilter = "unread",
    options: {
      allSubscribed?: boolean;
      folderId?: number;
      publishedWithinHours?: number;
      query?: string;
    } = {},
  ) {
    if (
      !options.allSubscribed &&
      options.folderId === undefined &&
      sourceIds.length === 0
    ) {
      return [];
    }

    const client = this.drizzleConnection.$client;

    if (
      !options.query &&
      options.publishedWithinHours === undefined &&
      !options.allSubscribed
    ) {
      if (options.folderId !== undefined) {
        if (filter === "unread" && cursor === undefined) {
          return await client<ListedArticleRow[]>`
            WITH "page" AS (
              SELECT "sub"."id", "sub"."published_at"
              FROM user_sources us
              CROSS JOIN LATERAL (
                SELECT a.id AS "id", a.published_at AS "published_at"
                FROM articles a
                WHERE a.source_id = us.source_id
                  AND a.last_seen_in_feed_at >= us.created_at
                  AND NOT EXISTS (
                    SELECT 1
                    FROM user_articles ua
                    WHERE ua.user_id = ${userId}
                      AND ua.source_id = a.source_id
                      AND ua.guid = a.guid
                      AND (
                        ua.deleted_at IS NOT NULL
                        OR (
                          ua.read_at IS NOT NULL
                          AND (a.updated_at IS NULL OR a.updated_at <= ua.read_at)
                        )
                      )
                  )
                ORDER BY a.published_at DESC, a.id DESC
                LIMIT 200
              ) "sub"
              WHERE us.user_id = ${userId}
                AND us.parent_id = ${options.folderId}
                AND (us.paused_until IS NULL OR us.paused_until <= NOW())
              ORDER BY "sub"."published_at" DESC, "sub"."id" DESC
              LIMIT 200
            )
            SELECT
              a.author AS "author",
              a.id::double precision AS "id",
              a.published_at AS "publishedAt",
              FALSE AS "read",
              a.updated_at::text AS "revision",
              a.source_id AS "sourceId",
              a.title AS "title",
              a.url AS "url"
            FROM "page"
            INNER JOIN articles a ON a.id = "page"."id"
            ORDER BY "page"."published_at" DESC, "page"."id" DESC
          `;
        }
        if (filter === "unread" && cursor !== undefined) {
          return await client<ListedArticleRow[]>`
            WITH "cursor_row" AS (
              SELECT published_at, id FROM articles WHERE id = ${cursor}
            ),
            "page" AS (
              SELECT "sub"."id", "sub"."published_at"
              FROM user_sources us
              CROSS JOIN "cursor_row"
              CROSS JOIN LATERAL (
                SELECT a.id AS "id", a.published_at AS "published_at"
                FROM articles a
                WHERE a.source_id = us.source_id
                  AND a.last_seen_in_feed_at >= us.created_at
                  AND NOT EXISTS (
                    SELECT 1
                    FROM user_articles ua
                    WHERE ua.user_id = ${userId}
                      AND ua.source_id = a.source_id
                      AND ua.guid = a.guid
                      AND (
                        ua.deleted_at IS NOT NULL
                        OR (
                          ua.read_at IS NOT NULL
                          AND (a.updated_at IS NULL OR a.updated_at <= ua.read_at)
                        )
                      )
                  )
                  AND (a.published_at, a.id) < ("cursor_row"."published_at", "cursor_row"."id")
                ORDER BY a.published_at DESC, a.id DESC
                LIMIT 200
              ) "sub"
              WHERE us.user_id = ${userId}
                AND us.parent_id = ${options.folderId}
                AND (us.paused_until IS NULL OR us.paused_until <= NOW())
              ORDER BY "sub"."published_at" DESC, "sub"."id" DESC
              LIMIT 200
            )
            SELECT
              a.author AS "author",
              a.id::double precision AS "id",
              a.published_at AS "publishedAt",
              FALSE AS "read",
              a.updated_at::text AS "revision",
              a.source_id AS "sourceId",
              a.title AS "title",
              a.url AS "url"
            FROM "page"
            INNER JOIN articles a ON a.id = "page"."id"
            ORDER BY "page"."published_at" DESC, "page"."id" DESC
          `;
        }
        if (filter === "all" && cursor === undefined) {
          return await client<ListedArticleRow[]>`
            WITH "page" AS (
              SELECT "sub"."id", "sub"."published_at", "sub"."read"
              FROM user_sources us
              CROSS JOIN LATERAL (
                SELECT
                  a.id AS "id",
                  a.published_at AS "published_at",
                  (
                    ua.user_id IS NOT NULL
                    AND ua.deleted_at IS NULL
                    AND ua.read_at IS NOT NULL
                    AND (a.updated_at IS NULL OR a.updated_at <= ua.read_at)
                  ) AS "read"
                FROM articles a
                LEFT JOIN user_articles ua
                  ON ua.user_id = ${userId}
                 AND ua.source_id = a.source_id
                 AND ua.guid = a.guid
                WHERE a.source_id = us.source_id
                  AND a.last_seen_in_feed_at >= us.created_at
                  AND (ua.user_id IS NULL OR ua.deleted_at IS NULL)
                ORDER BY a.published_at DESC, a.id DESC
                LIMIT 200
              ) "sub"
              WHERE us.user_id = ${userId}
                AND us.parent_id = ${options.folderId}
              ORDER BY "sub"."published_at" DESC, "sub"."id" DESC
              LIMIT 200
            )
            SELECT
              a.author AS "author",
              a.id::double precision AS "id",
              a.published_at AS "publishedAt",
              "page"."read" AS "read",
              a.updated_at::text AS "revision",
              a.source_id AS "sourceId",
              a.title AS "title",
              a.url AS "url"
            FROM "page"
            INNER JOIN articles a ON a.id = "page"."id"
            ORDER BY "page"."published_at" DESC, "page"."id" DESC
          `;
        }
      } else if (sourceIds.length === 1 && cursor === undefined) {
        const sourceId = sourceIds[0]!;
        if (filter === "unread") {
          return await client<ListedArticleRow[]>`
            WITH "page" AS (
              SELECT a.id AS "id", a.published_at AS "published_at"
              FROM articles a
              INNER JOIN user_sources us
                ON us.user_id = ${userId}
               AND us.source_id = a.source_id
               AND a.last_seen_in_feed_at >= us.created_at
               AND (us.paused_until IS NULL OR us.paused_until <= NOW())
              WHERE a.source_id = ${sourceId}
                AND NOT EXISTS (
                  SELECT 1
                  FROM user_articles ua
                  WHERE ua.user_id = ${userId}
                    AND ua.source_id = a.source_id
                    AND ua.guid = a.guid
                    AND (
                      ua.deleted_at IS NOT NULL
                      OR (
                        ua.read_at IS NOT NULL
                        AND (a.updated_at IS NULL OR a.updated_at <= ua.read_at)
                      )
                    )
                )
              ORDER BY a.published_at DESC, a.id DESC
              LIMIT 200
            )
            SELECT
              a.author AS "author",
              a.id::double precision AS "id",
              a.published_at AS "publishedAt",
              FALSE AS "read",
              a.updated_at::text AS "revision",
              a.source_id AS "sourceId",
              a.title AS "title",
              a.url AS "url"
            FROM "page"
            INNER JOIN articles a ON a.id = "page"."id"
            ORDER BY "page"."published_at" DESC, "page"."id" DESC
          `;
        }
      }
    }

    if (
      options.allSubscribed &&
      !options.query &&
      options.publishedWithinHours === todayWindowHours &&
      filter === "unread" &&
      cursor === undefined
    ) {
      return await client<ListedArticleRow[]>`
        WITH "page" AS (
          SELECT a.id AS "id", a.published_at AS "published_at"
          FROM articles a
          INNER JOIN user_sources us
            ON us.user_id = ${userId}
           AND us.source_id = a.source_id
           AND a.last_seen_in_feed_at >= us.created_at
           AND (us.paused_until IS NULL OR us.paused_until <= NOW())
          WHERE a.published_at >= NOW() - INTERVAL '24 hours'
            AND NOT EXISTS (
              SELECT 1
              FROM user_articles ua
              WHERE ua.user_id = ${userId}
                AND ua.source_id = a.source_id
                AND ua.guid = a.guid
                AND (
                  ua.deleted_at IS NOT NULL
                  OR (
                    ua.read_at IS NOT NULL
                    AND (a.updated_at IS NULL OR a.updated_at <= ua.read_at)
                  )
                )
            )
          ORDER BY a.published_at DESC, a.id DESC
          LIMIT 200
        )
        SELECT
          a.author AS "author",
          a.id::double precision AS "id",
          a.published_at AS "publishedAt",
          FALSE AS "read",
          a.updated_at::text AS "revision",
          a.source_id AS "sourceId",
          a.title AS "title",
          a.url AS "url"
        FROM "page"
        INNER JOIN articles a ON a.id = "page"."id"
        ORDER BY "page"."published_at" DESC, "page"."id" DESC
      `;
    }

    if (
      options.query &&
      options.allSubscribed &&
      options.publishedWithinHours === undefined &&
      filter === "all" &&
      cursor === undefined
    ) {
      return await client<ListedArticleRow[]>`
        WITH "matched" AS MATERIALIZED (
          SELECT
            a.id AS "id",
            a.published_at AS "published_at",
            a.source_id AS "source_id",
            a.guid AS "guid",
            a.updated_at AS "updated_at"
          FROM articles a
          INNER JOIN user_sources us
            ON us.user_id = ${userId}
           AND us.source_id = a.source_id
           AND a.last_seen_in_feed_at >= us.created_at
          WHERE a.search_vector @@ plainto_tsquery('english', ${options.query})
          ORDER BY a.published_at DESC, a.id DESC
        ),
        "page" AS (
          SELECT
            m.id,
            m.published_at,
            (
              ua.user_id IS NOT NULL
              AND ua.deleted_at IS NULL
              AND ua.read_at IS NOT NULL
              AND (m.updated_at IS NULL OR m.updated_at <= ua.read_at)
            ) AS "read"
          FROM "matched" m
          LEFT JOIN LATERAL (
            SELECT ua.user_id, ua.read_at, ua.deleted_at
            FROM user_articles ua
            WHERE ua.user_id = ${userId}
              AND ua.source_id = m.source_id
              AND ua.guid = m.guid
            LIMIT 1
          ) ua ON TRUE
          WHERE ua.user_id IS NULL OR ua.deleted_at IS NULL
          LIMIT 200
        )
        SELECT
          a.author AS "author",
          a.id::double precision AS "id",
          a.published_at AS "publishedAt",
          "page"."read" AS "read",
          a.updated_at::text AS "revision",
          a.source_id AS "sourceId",
          a.title AS "title",
          a.url AS "url"
        FROM "page"
        INNER JOIN articles a ON a.id = "page"."id"
        ORDER BY "page"."published_at" DESC, "page"."id" DESC
      `;
    }

    const stateJoinType = filter === "read" ? sql`INNER JOIN` : sql`LEFT JOIN`;
    const readExpr = readProjection(filter);

    if (options.query) {
      const scopeWhere = options.allSubscribed
        ? sql`TRUE`
        : options.folderId === undefined
          ? inArray(articles.sourceId, sourceIds)
          : eq(userSources.parentId, options.folderId);
      const windowWhere = options.publishedWithinHours
        ? sql`AND ${articles.publishedAt} >= NOW() - (${options.publishedWithinHours} * INTERVAL '1 hour')`
        : sql``;
      const snoozeWhere =
        filter === "unread"
          ? sql`AND (${userSources.pausedUntil} IS NULL OR ${userSources.pausedUntil} <= NOW())`
          : sql``;
      const cursorCte = cursor
        ? sql`"cursor_row" AS (
            SELECT ${articles.publishedAt} AS "published_at", ${articles.id} AS "id"
            FROM ${articles}
            WHERE ${articles.id} = ${cursor}
          ),`
        : sql``;
      const cursorJoin = cursor ? sql`CROSS JOIN "cursor_row"` : sql``;
      const cursorWhere = cursor
        ? sql`AND (${articles.publishedAt}, ${articles.id}) < ("cursor_row"."published_at", "cursor_row"."id")`
        : sql``;
      const stateFilter =
        filter === "unread"
          ? sql`("ua"."user_id" IS NULL OR ("ua"."deleted_at" IS NULL AND ("ua"."read_at" IS NULL OR "m"."updated_at" > "ua"."read_at")))`
          : filter === "read"
            ? sql`("ua"."deleted_at" IS NULL AND "ua"."read_at" IS NOT NULL AND ("m"."updated_at" IS NULL OR "m"."updated_at" <= "ua"."read_at"))`
            : sql`("ua"."user_id" IS NULL OR "ua"."deleted_at" IS NULL)`;
      const searchReadExpr =
        filter === "unread"
          ? sql`FALSE`
          : filter === "read"
            ? sql`TRUE`
            : sql`("ua"."user_id" IS NOT NULL AND "ua"."deleted_at" IS NULL AND "ua"."read_at" IS NOT NULL AND ("m"."updated_at" IS NULL OR "m"."updated_at" <= "ua"."read_at"))`;
      const rows: unknown = await this.drizzleConnection.execute(sql`
        WITH ${cursorCte}
        "matched" AS MATERIALIZED (
          SELECT ${articles.id} AS "id",
            ${articles.publishedAt} AS "published_at",
            ${articles.sourceId} AS "source_id",
            ${articles.guid} AS "guid",
            ${articles.updatedAt} AS "updated_at"
          FROM ${articles}
          INNER JOIN ${userSources} ON ${userArticleAccessJoin(userId)}
          ${cursorJoin}
          WHERE ${scopeWhere}
            AND ${articles.searchVector} @@ plainto_tsquery('english', ${options.query})
            ${windowWhere}
            ${snoozeWhere}
            ${cursorWhere}
          ORDER BY ${articles.publishedAt} DESC, ${articles.id} DESC
        ),
        "page" AS (
          SELECT "m"."id", "m"."published_at", ${searchReadExpr} AS "read"
          FROM "matched" "m"
          ${stateJoinType} LATERAL (
            SELECT ${userArticles.userId} AS "user_id",
              ${userArticles.readAt} AS "read_at",
              ${userArticles.deletedAt} AS "deleted_at"
            FROM ${userArticles}
            WHERE ${userArticles.userId} = ${userId}
              AND ${userArticles.sourceId} = "m"."source_id"
              AND ${userArticles.guid} = "m"."guid"
            LIMIT 1
          ) "ua" ON TRUE
          WHERE ${stateFilter}
          LIMIT ${pageLimitSql}
        )
        SELECT ${articles.author} AS "author",
          ${articles.id}::double precision AS "id",
          ${articles.publishedAt} AS "publishedAt",
          "page"."read" AS "read",
          ${articles.updatedAt}::text AS "revision",
          ${articles.sourceId} AS "sourceId",
          ${articles.title} AS "title",
          ${articles.url} AS "url"
        FROM "page"
        INNER JOIN ${articles} ON ${articles.id} = "page"."id"
        ORDER BY "page"."published_at" DESC, "page"."id" DESC
      `);
      if (!isListedArticleRows(rows)) {
        throw new Error("Database returned an invalid article row");
      }
      return rows;
    }

    if (options.allSubscribed && options.publishedWithinHours !== undefined) {
      const windowInterval = sql.raw(
        `'${Math.trunc(options.publishedWithinHours)} hours'`,
      );
      const snoozeWhere =
        filter === "unread"
          ? sql`AND (${userSources.pausedUntil} IS NULL OR ${userSources.pausedUntil} <= NOW())`
          : sql``;
      const cursorCte = cursor
        ? sql`"cursor_row" AS (
            SELECT ${articles.publishedAt} AS "published_at", ${articles.id} AS "id"
            FROM ${articles}
            WHERE ${articles.id} = ${cursor}
          ),`
        : sql``;
      const cursorJoin = cursor ? sql`CROSS JOIN "cursor_row"` : sql``;
      const cursorWhere = cursor
        ? sql`AND (${articles.publishedAt}, ${articles.id}) < ("cursor_row"."published_at", "cursor_row"."id")`
        : sql``;
      const stateFilter =
        filter === "unread"
          ? sql`("ua"."user_id" IS NULL OR ("ua"."deleted_at" IS NULL AND ("ua"."read_at" IS NULL OR ${articles.updatedAt} > "ua"."read_at")))`
          : filter === "read"
            ? sql`("ua"."deleted_at" IS NULL AND "ua"."read_at" IS NOT NULL AND (${articles.updatedAt} IS NULL OR ${articles.updatedAt} <= "ua"."read_at"))`
            : sql`("ua"."user_id" IS NULL OR "ua"."deleted_at" IS NULL)`;
      const todayReadExpr =
        filter === "unread"
          ? sql`FALSE`
          : filter === "read"
            ? sql`TRUE`
            : sql`("ua"."user_id" IS NOT NULL AND "ua"."deleted_at" IS NULL AND "ua"."read_at" IS NOT NULL AND (${articles.updatedAt} IS NULL OR ${articles.updatedAt} <= "ua"."read_at"))`;
      const rows: unknown = await this.drizzleConnection.execute(sql`
        WITH ${cursorCte}
        "page" AS (
          SELECT ${articles.id} AS "id",
            ${articles.publishedAt} AS "published_at",
            ${todayReadExpr} AS "read"
          FROM ${articles}
          INNER JOIN ${userSources}
            ON ${userArticleAccessJoin(userId)}
            ${snoozeWhere}
          ${cursorJoin}
          ${stateJoinType} LATERAL (
            SELECT ${userArticles.userId} AS "user_id",
              ${userArticles.readAt} AS "read_at",
              ${userArticles.deletedAt} AS "deleted_at"
            FROM ${userArticles}
            WHERE ${userArticles.userId} = ${userId}
              AND ${userArticles.sourceId} = ${articles.sourceId}
              AND ${userArticles.guid} = ${articles.guid}
            LIMIT 1
          ) "ua" ON TRUE
          WHERE ${articles.publishedAt} >= NOW() - INTERVAL ${windowInterval}
            AND ${stateFilter}
            ${cursorWhere}
          ORDER BY ${articles.publishedAt} DESC, ${articles.id} DESC
          LIMIT ${pageLimitSql}
        )
        SELECT ${articles.author} AS "author",
          ${articles.id}::double precision AS "id",
          ${articles.publishedAt} AS "publishedAt",
          "page"."read" AS "read",
          ${articles.updatedAt}::text AS "revision",
          ${articles.sourceId} AS "sourceId",
          ${articles.title} AS "title",
          ${articles.url} AS "url"
        FROM "page"
        INNER JOIN ${articles} ON ${articles.id} = "page"."id"
        ORDER BY "page"."published_at" DESC, "page"."id" DESC
      `);
      if (!isListedArticleRows(rows)) {
        throw new Error("Database returned an invalid article row");
      }
      return rows;
    }

    if (
      options.allSubscribed ||
      options.folderId !== undefined ||
      sourceIds.length > 1
    ) {
      const scopeFilter = options.allSubscribed
        ? sql`TRUE`
        : options.folderId === undefined
          ? inArray(userSources.sourceId, sourceIds)
          : eq(userSources.parentId, options.folderId);
      const snoozeFilter =
        filter === "unread"
          ? sql`AND (${userSources.pausedUntil} IS NULL OR ${userSources.pausedUntil} <= NOW())`
          : sql``;
      const windowFilter = options.publishedWithinHours
        ? sql`AND ${articles.publishedAt} >= NOW() - (${options.publishedWithinHours} * INTERVAL '1 hour')`
        : sql``;
      const cursorCte = cursor
        ? sql`"cursor_row" AS (
            SELECT ${articles.publishedAt} AS "published_at", ${articles.id} AS "id"
            FROM ${articles}
            WHERE ${articles.id} = ${cursor}
          ),`
        : sql``;
      const cursorJoin = cursor ? sql`CROSS JOIN "cursor_row"` : sql``;
      const cursorFilter = cursor
        ? sql`AND (${articles.publishedAt}, ${articles.id}) < ("cursor_row"."published_at", "cursor_row"."id")`
        : sql``;
      const rows: unknown = await this.drizzleConnection.execute(sql`
        WITH ${cursorCte}
        "page" AS (
          SELECT "sub"."id", "sub"."published_at", "sub"."read"
          FROM ${userSources}
          ${cursorJoin}
          CROSS JOIN LATERAL (
            SELECT ${articles.id} AS "id",
              ${articles.publishedAt} AS "published_at",
              ${readExpr} AS "read"
            FROM ${articles}
            ${stateJoinType} ${userArticles}
              ON ${userArticleStateJoin(userId)}
            WHERE ${articles.sourceId} = ${userSources.sourceId}
              AND ${subscriptionSeesArticle(articles.lastSeenInFeedAt, userSources.createdAt)}
              ${windowFilter}
              AND ${articleFilterCondition(filter)}
              ${cursorFilter}
            ORDER BY ${articles.publishedAt} DESC, ${articles.id} DESC
            LIMIT ${pageLimitSql}
          ) "sub"
          WHERE ${userSources.userId} = ${userId}
            AND ${scopeFilter}
            ${snoozeFilter}
          ORDER BY "sub"."published_at" DESC, "sub"."id" DESC
          LIMIT ${pageLimitSql}
        )
        SELECT ${articles.author} AS "author",
          ${articles.id}::double precision AS "id",
          ${articles.publishedAt} AS "publishedAt",
          "page"."read" AS "read",
          ${articles.updatedAt}::text AS "revision",
          ${articles.sourceId} AS "sourceId",
          ${articles.title} AS "title",
          ${articles.url} AS "url"
        FROM "page"
        INNER JOIN ${articles} ON ${articles.id} = "page"."id"
        ORDER BY "page"."published_at" DESC, "page"."id" DESC
      `);
      if (!isListedArticleRows(rows)) {
        throw new Error("Database returned an invalid article row");
      }
      return rows;
    }

    const scopeWhere = options.allSubscribed
      ? sql`TRUE`
      : options.folderId === undefined
        ? inArray(articles.sourceId, sourceIds)
        : eq(userSources.parentId, options.folderId);
    const windowWhere = options.publishedWithinHours
      ? sql`AND ${articles.publishedAt} >= NOW() - (${options.publishedWithinHours} * INTERVAL '1 hour')`
      : sql``;
    const queryWhere = options.query
      ? sql`AND ${articles.searchVector} @@ plainto_tsquery('english', ${options.query})`
      : sql``;
    const snoozeWhere =
      filter === "unread"
        ? sql`AND (${userSources.pausedUntil} IS NULL OR ${userSources.pausedUntil} <= NOW())`
        : sql``;
    const cursorWhere = cursor
      ? sql`AND (${articles.publishedAt}, ${articles.id}) < (
          (SELECT ${cursorRow.publishedAt} FROM ${articles} ${cursorRow} WHERE ${cursorRow.id} = ${cursor}),
          ${cursor}
        )`
      : sql``;
    const rows: unknown = await this.drizzleConnection.execute(sql`
      WITH "page" AS (
        SELECT ${articles.id} AS "id",
          ${articles.publishedAt} AS "published_at",
          ${readExpr} AS "read"
        FROM ${articles}
        INNER JOIN ${userSources} ON ${userArticleAccessJoin(userId)}
        ${stateJoinType} ${userArticles} ON ${userArticleStateJoin(userId)}
        WHERE ${scopeWhere}
          ${windowWhere}
          ${queryWhere}
          AND ${articleFilterCondition(filter)}
          ${snoozeWhere}
          ${cursorWhere}
        ORDER BY ${articles.publishedAt} DESC, ${articles.id} DESC
        LIMIT ${pageLimitSql}
      )
      SELECT ${articles.author} AS "author",
        ${articles.id}::double precision AS "id",
        ${articles.publishedAt} AS "publishedAt",
        "page"."read" AS "read",
        ${articles.updatedAt}::text AS "revision",
        ${articles.sourceId} AS "sourceId",
        ${articles.title} AS "title",
        ${articles.url} AS "url"
      FROM "page"
      INNER JOIN ${articles} ON ${articles.id} = "page"."id"
      ORDER BY "page"."published_at" DESC, "page"."id" DESC
    `);
    if (!isListedArticleRows(rows)) {
      throw new Error("Database returned an invalid article row");
    }
    return rows;
  }

  public async batchUpsertArticles(
    articlePayloads: ArticlePayload[],
  ): Promise<number> {
    const deduped = [
      ...new Map(
        articlePayloads.map((payload) => [
          `${payload.sourceId} ${payload.guid}`,
          payload,
        ]),
      ).values(),
    ];

    const fieldChange = sql`
      excluded.author IS DISTINCT FROM ${articles.author}
      OR excluded.content IS DISTINCT FROM ${articles.content}
      OR excluded.title IS DISTINCT FROM ${articles.title}
      OR excluded.url IS DISTINCT FROM ${articles.url}
      OR (
        excluded.updated_at IS NOT NULL
        AND excluded.published_at IS DISTINCT FROM ${articles.publishedAt}
      )
    `;
    const timestampAdvance = sql`
      excluded.updated_at IS NOT NULL
      AND (
        ${articles.updatedAt} IS NULL
        OR excluded.updated_at > ${articles.updatedAt}
      )
    `;
    const BATCH_SIZE = 100;
    const batches = [];
    for (const sourcePayloads of Map.groupBy(
      deduped,
      (payload) => payload.sourceId,
    ).values()) {
      for (let i = 0; i < sourcePayloads.length; i += BATCH_SIZE) {
        batches.push(sourcePayloads.slice(i, i + BATCH_SIZE));
      }
    }

    const db: BunSQLDatabase<typeof schema> = this.drizzleConnection;
    let changed = 0;
    for (const batch of batches) {
      const sourceId = batch[0]!.sourceId;
      const latestSubscription = sql`(
        SELECT MAX(${userSources.createdAt})
        FROM ${userSources}
        WHERE ${userSources.sourceId} = ${sourceId}
      )`;
      const updatedAtText = sql<null | string>`${articles.updatedAt}::text`;
      // eslint-disable-next-line no-await-in-loop -- Sequential batches bound database pressure.
      const before = await db
        .select({
          author: articles.author,
          contentHash: sql<string>`md5(${articles.content})`,
          enclosures: articles.enclosures,
          guid: articles.guid,
          hidden: sql<boolean>`COALESCE(NOT ${subscriptionSeesArticle(articles.lastSeenInFeedAt, latestSubscription)}, false)`,
          publishedAt: articles.publishedAt,
          revision: updatedAtText,
          stampDue: sql<boolean>`${articles.lastSeenInFeedAt} < GREATEST(
            NOW() - ${lastSeenBumpThrottleHours} * INTERVAL '1 hour',
            ${latestSubscription}
          )`,
          title: articles.title,
          updatedAt: articles.updatedAt,
          url: articles.url,
        })
        .from(articles)
        .where(
          and(
            eq(articles.sourceId, sourceId),
            inArray(
              articles.guid,
              batch.map((payload) => payload.guid),
            ),
          ),
        );
      const beforeByGuid = new Map(before.map((row) => [row.guid, row]));

      const edited: ArticlePayload[] = [];
      const seenAgain: string[] = [];
      for (const payload of batch) {
        const stored = beforeByGuid.get(payload.guid);
        if (!stored || !storesNothingNew(payload, stored)) edited.push(payload);
        else if (stored.stampDue) {
          seenAgain.push(payload.guid);
          if (stored.hidden) changed++;
        }
      }
      if (seenAgain.length > 0) {
        // eslint-disable-next-line no-await-in-loop -- Sequential batches bound database pressure.
        await db
          .update(articles)
          .set({
            lastSeenInFeedAt: sql`NOW()`,
            sanitizedVersion: sql`GREATEST(${articles.sanitizedVersion}, ${batch[0]!.sanitizedVersion ?? 0})`,
          })
          .where(
            and(
              eq(articles.sourceId, sourceId),
              inArray(articles.guid, seenAgain),
            ),
          );
      }

      const upsert = async (payloads: ArticlePayload[]) =>
        await this.drizzleConnection
          .insert(articles)
          .values(
            payloads.map((payload) =>
              Object.assign({}, payload, { lastSeenInFeedAt: sql`NOW()` }),
            ),
          )
          .onConflictDoUpdate({
            set: {
              author: sql`excluded.author`,
              content: sql`excluded.content`,
              enclosures: sql`excluded.enclosures`,
              lastSeenInFeedAt: sql`excluded.last_seen_in_feed_at`,
              publishedAt: sql`
              CASE
                WHEN excluded.updated_at IS NOT NULL THEN excluded.published_at
                ELSE ${articles.publishedAt}
              END
            `,
              sanitizedVersion: sql`
              CASE
                WHEN excluded.content IS DISTINCT FROM ${articles.content} THEN excluded.sanitized_version
                ELSE GREATEST(${articles.sanitizedVersion}, excluded.sanitized_version)
              END
            `,
              title: sql`excluded.title`,
              updatedAt: sql`
              CASE
                WHEN ${fieldChange} THEN
                  CASE
                    WHEN ${timestampAdvance} THEN excluded.updated_at
                    ELSE GREATEST(
                      excluded.last_seen_in_feed_at,
                      COALESCE(
                        ${articles.updatedAt} + INTERVAL '1 microsecond',
                        '-infinity'::timestamp
                      )
                    )
                  END
                WHEN ${timestampAdvance} THEN excluded.updated_at
                ELSE ${articles.updatedAt}
              END
            `,
              url: sql`excluded.url`,
            },
            setWhere: sql`
            excluded.last_seen_in_feed_at >= ${articles.lastSeenInFeedAt}
            AND (
              ${fieldChange}
              OR ${timestampAdvance}
              OR ${articles.lastSeenInFeedAt} < GREATEST(
                excluded.last_seen_in_feed_at - ${lastSeenBumpThrottleHours} * INTERVAL '1 hour',
                ${latestSubscription}
              )
            )
          `,
            target: [articles.sourceId, articles.guid],
          })
          .returning({ guid: articles.guid, revision: updatedAtText });

      let written: StoredRevision[] = [];
      if (edited.length > 0) {
        try {
          // eslint-disable-next-line no-await-in-loop -- Sequential batches bound database pressure.
          written = await upsert(edited);
        } catch (error) {
          if (deduped.length === 1 || !isUnstorableValue(error)) throw error;
          // eslint-disable-next-line no-await-in-loop -- Sequential batches bound database pressure.
          written = await storeOneByOne(edited, upsert);
        }
      }

      for (const row of written) {
        const previous = beforeByGuid.get(row.guid);
        if (
          previous === undefined ||
          previous.hidden ||
          previous.revision !== row.revision
        ) {
          changed++;
        }
      }
    }
    return changed;
  }

  public async setUserArticlesRead(
    articleIdList: number[],
    userId: number,
    read: boolean,
  ): Promise<{
    articleIds: number[];
    sourceIds: number[];
    unreadCounts?: Record<string, number>;
  }> {
    return await this.markUserArticles(articleIdList, userId, {
      readAt: read ? new Date() : null,
    });
  }

  public async removeUserArticles(
    articleIdList: number[],
    userId: number,
  ): Promise<{
    articleIds: number[];
    sourceIds: number[];
    unreadCounts?: Record<string, number>;
  }> {
    return await this.markUserArticles(articleIdList, userId, {
      deletedAt: new Date(),
    });
  }

  private async markUserArticles(
    articleIdList: number[],
    userId: number,
    mark: { deletedAt: Date } | { readAt: Date | null },
  ): Promise<{
    articleIds: number[];
    sourceIds: number[];
    unreadCounts: Record<string, number>;
  }> {
    if (articleIdList.length === 0) {
      return { articleIds: [], sourceIds: [], unreadCounts: {} };
    }

    const removing = "deletedAt" in mark;
    const stamp = removing ? mark.deletedAt : mark.readAt;

    const rows = await this.drizzleConnection.$client.begin(async (client) => {
      const idArray = client.array(articleIdList, "int8");
      await client`
        SELECT us.id
        FROM user_sources us
        WHERE us.user_id = ${userId}
          AND us.source_id IN (
            SELECT a.source_id FROM articles a WHERE a.id = ANY(${idArray})
          )
        ORDER BY us.id
        FOR NO KEY UPDATE
      `;
      return removing
        ? await client<
            {
              id: number;
              pausedUntil: Date | null;
              sourceId: number;
              unreadCount: number;
            }[]
          >`
          WITH "authorized" AS (
            SELECT a.guid, a.id, a.source_id
            FROM articles a
            INNER JOIN user_sources us
              ON us.user_id = ${userId}
             AND us.source_id = a.source_id
             AND a.last_seen_in_feed_at >= us.created_at
            WHERE a.id = ANY(${idArray})
          ),
          "upserted" AS (
            INSERT INTO user_articles (deleted_at, guid, read_at, source_id, user_id)
            SELECT ${stamp}::timestamptz, guid, NULL, source_id, ${userId}
            FROM "authorized"
            ON CONFLICT (user_id, source_id, guid)
            DO UPDATE SET deleted_at = excluded.deleted_at
            RETURNING source_id, guid, read_at, deleted_at
          ),
          "affected" AS (
            SELECT DISTINCT source_id FROM "authorized"
          ),
          "recounted" AS (
            UPDATE user_sources us
            SET unread_count = (
              SELECT COUNT(*)
              FROM articles a
              LEFT JOIN "upserted" u
                ON u.source_id = a.source_id AND u.guid = a.guid
              LEFT JOIN user_articles ua
                ON u.guid IS NULL
               AND ua.user_id = ${userId}
               AND ua.source_id = a.source_id
               AND ua.guid = a.guid
              WHERE a.source_id = us.source_id
                AND a.last_seen_in_feed_at >= us.created_at
                AND (
                  (
                    u.guid IS NOT NULL
                    AND u.deleted_at IS NULL
                    AND (u.read_at IS NULL OR a.updated_at > u.read_at)
                  )
                  OR (
                    u.guid IS NULL
                    AND (
                      ua.user_id IS NULL
                      OR (
                        ua.deleted_at IS NULL
                        AND (ua.read_at IS NULL OR a.updated_at > ua.read_at)
                      )
                    )
                  )
                )
            )
            FROM "affected"
            WHERE us.user_id = ${userId}
              AND us.source_id = "affected".source_id
            RETURNING
              us.paused_until AS "pausedUntil",
              us.source_id AS "sourceId",
              us.unread_count AS "unreadCount"
          )
          SELECT
            auth.id::double precision AS "id",
            auth.source_id AS "sourceId",
            r."pausedUntil",
            r."unreadCount"
          FROM "authorized" auth
          INNER JOIN "recounted" r ON r."sourceId" = auth.source_id
        `
        : await client<
            {
              id: number;
              pausedUntil: Date | null;
              sourceId: number;
              unreadCount: number;
            }[]
          >`
          WITH "authorized" AS (
            SELECT a.guid, a.id, a.source_id, a.updated_at
            FROM articles a
            INNER JOIN user_sources us
              ON us.user_id = ${userId}
             AND us.source_id = a.source_id
             AND a.last_seen_in_feed_at >= us.created_at
            WHERE a.id = ANY(${idArray})
          ),
          "upserted" AS (
            INSERT INTO user_articles (deleted_at, guid, read_at, source_id, user_id)
            SELECT
              NULL,
              guid,
              CASE
                WHEN ${stamp}::timestamptz IS NOT NULL
                THEN GREATEST(${stamp}::timestamptz, updated_at)
              END,
              source_id,
              ${userId}
            FROM "authorized"
            ON CONFLICT (user_id, source_id, guid)
            DO UPDATE SET read_at = excluded.read_at
            RETURNING source_id, guid, read_at, deleted_at
          ),
          "affected" AS (
            SELECT DISTINCT source_id FROM "authorized"
          ),
          "recounted" AS (
            UPDATE user_sources us
            SET unread_count = (
              SELECT COUNT(*)
              FROM articles a
              LEFT JOIN "upserted" u
                ON u.source_id = a.source_id AND u.guid = a.guid
              LEFT JOIN user_articles ua
                ON u.guid IS NULL
               AND ua.user_id = ${userId}
               AND ua.source_id = a.source_id
               AND ua.guid = a.guid
              WHERE a.source_id = us.source_id
                AND a.last_seen_in_feed_at >= us.created_at
                AND (
                  (
                    u.guid IS NOT NULL
                    AND u.deleted_at IS NULL
                    AND (u.read_at IS NULL OR a.updated_at > u.read_at)
                  )
                  OR (
                    u.guid IS NULL
                    AND (
                      ua.user_id IS NULL
                      OR (
                        ua.deleted_at IS NULL
                        AND (ua.read_at IS NULL OR a.updated_at > ua.read_at)
                      )
                    )
                  )
                )
            )
            FROM "affected"
            WHERE us.user_id = ${userId}
              AND us.source_id = "affected".source_id
            RETURNING
              us.paused_until AS "pausedUntil",
              us.source_id AS "sourceId",
              us.unread_count AS "unreadCount"
          )
          SELECT
            auth.id::double precision AS "id",
            auth.source_id AS "sourceId",
            r."pausedUntil",
            r."unreadCount"
          FROM "authorized" auth
          INNER JOIN "recounted" r ON r."sourceId" = auth.source_id
        `;
    });

    const articleIds: number[] = [];
    const sourceIds: number[] = [];
    const unreadCounts: Record<string, number> = {};
    for (const row of rows) {
      articleIds.push(row.id);
      const key = String(row.sourceId);
      if (!(key in unreadCounts)) {
        sourceIds.push(row.sourceId);
        unreadCounts[key] = isSnoozed(row.pausedUntil) ? 0 : row.unreadCount;
      }
    }
    return { articleIds, sourceIds, unreadCounts };
  }
}
