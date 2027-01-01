import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import type { SourceSort } from "#shared/contracts/source-sort.ts";
import {
  type DatabaseConnection,
  hasSqlState,
} from "#platform/db/connection.ts";
import type * as schema from "#platform/db/schema.ts";
import {
  type FetchTrigger,
  type Source,
  sources,
} from "#platform/db/schemas/sources.ts";
import { articles } from "#platform/db/schemas/articles.ts";
import { userSources } from "#platform/db/schemas/user-sources.ts";
import {
  hasSubscriber,
  inSubscriberlessGrace,
} from "#features/feeds/retention.ts";
import {
  clampToPollFloor,
  failureBackoffMaxSteps,
  goneRetryMs,
  longestSilenceMs,
  pollFloorMs,
  webSubFallbackPollMs,
} from "#features/feeds/source-schedule-policy.ts";
import { faviconGatherWindowMs } from "#features/feeds/favicon-refresher.ts";

const gatherBatchLimit = 500;
const sourceSortOrderSql = {
  createdAt: {
    asc: "s.created_at ASC, s.id ASC",
    desc: "s.created_at DESC, s.id ASC",
  },
  lastAttempt: {
    asc: "s.last_attempt ASC, s.id ASC",
    desc: "s.last_attempt DESC, s.id ASC",
  },
  lastSuccess: {
    asc: "s.last_success ASC, s.id ASC",
    desc: "s.last_success DESC, s.id ASC",
  },
  recentFailures: {
    asc: "s.recent_failures ASC, s.id ASC",
    desc: "s.recent_failures DESC, s.id ASC",
  },
  subscriberCount: {
    asc: "COALESCE(sc.count, 0) ASC, s.id ASC",
    desc: "COALESCE(sc.count, 0) DESC, s.id ASC",
  },
  url: { asc: "s.url ASC, s.id ASC", desc: "s.url DESC, s.id ASC" },
} satisfies Record<SourceSort, Record<"asc" | "desc", string>>;

type AdminSourceRow = {
  createdAt: Date;
  homeUrl: string;
  id: number;
  lastAttempt: Date | null;
  lastFetchTrigger: FetchTrigger | null;
  lastSuccess: Date | null;
  recentFailureDetails: string;
  recentFailures: number;
  subscriberCount: number;
  url: string;
  websubStatus: "failed" | "none" | "pending" | "verified";
};

const insertBatchSize = 1_000;

export const inInsertBatches = <T>(rows: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(rows.length / insertBatchSize) }, (_, index) =>
    rows.slice(index * insertBatchSize, (index + 1) * insertBatchSize),
  );

export function failureReason(error: unknown): string {
  let root = error;
  while (root instanceof Error && root.cause instanceof Error)
    root = root.cause;
  return root instanceof Error ? root.message : String(root);
}

type SourceUrlUpdateResult = "conflict" | "not-found" | "updated";

export class SourcesDataService {
  constructor(private readonly drizzleConnection: DatabaseConnection) {}

  public async addSource({
    homeUrl,
    kind,
    reservedBy,
    url,
  }:
    | { homeUrl: string; kind: "email"; reservedBy?: number; url: string }
    | {
        homeUrl?: string | undefined;
        kind?: "feed" | undefined;
        reservedBy?: undefined;
        url: string;
      }): Promise<Source> {
    const inserted = (
      await this.drizzleConnection
        .insert(sources)
        .values({
          homeUrl: homeUrl ?? new URL(url).origin,
          kind,
          reservedBy,
          url,
        })
        .onConflictDoNothing({ target: sources.url })
        .returning()
    ).at(0);
    if (inserted) return inserted;

    const existing = (
      await this.drizzleConnection
        .select()
        .from(sources)
        .where(eq(sources.url, url))
    ).at(0);
    if (!existing) throw new Error("Source conflict resolved without a row");
    return existing;
  }

  public async addSources(
    feeds: readonly { homeUrl: string; url: string }[],
    db: Pick<BunSQLDatabase<typeof schema>, "insert" | "select">,
  ): Promise<Map<string, number>> {
    const idsByUrl = new Map<string, number>();
    /* eslint-disable no-await-in-loop -- Sources are locked in the caller's order. */
    for (const batch of inInsertBatches(feeds)) {
      const inserted = await db
        .insert(sources)
        .values(batch)
        .onConflictDoNothing({ target: sources.url })
        .returning({ id: sources.id, url: sources.url });
      for (const { id, url } of inserted) idsByUrl.set(url, id);

      const stored = batch
        .map(({ url }) => url)
        .filter((url) => !idsByUrl.has(url));
      if (stored.length === 0) continue;
      const existing = await db
        .select({ id: sources.id, url: sources.url })
        .from(sources)
        .where(inArray(sources.url, stored))
        .for("key share");
      for (const { id, url } of existing) idsByUrl.set(url, id);
    }
    /* eslint-enable no-await-in-loop */
    return idsByUrl;
  }

  public async findSourceById(
    sourceId: number,
  ): Promise<(Source & { subscriberCount: number }) | undefined> {
    const { favicon: _favicon, ...columnsWithoutFavicon } =
      getTableColumns(sources);
    return (
      await this.drizzleConnection
        .select({
          ...columnsWithoutFavicon,
          subscriberCount: this.drizzleConnection.$count(
            userSources,
            eq(userSources.sourceId, sources.id),
          ),
        })
        .from(sources)
        .where(eq(sources.id, sourceId))
        .limit(1)
    ).at(0);
  }

  public async findSourceByUrl(url: string): Promise<Source | undefined> {
    return (
      await this.drizzleConnection
        .select()
        .from(sources)
        .where(eq(sources.url, url))
    ).at(0);
  }

  public async findMailRecipient(url: string): Promise<Source | undefined> {
    return (
      await this.drizzleConnection
        .select()
        .from(sources)
        .where(
          and(
            eq(sources.url, url),
            or(inSubscriberlessGrace, hasSubscriber(this.drizzleConnection)),
          ),
        )
    ).at(0);
  }

  public async getSourcesDueFaviconRefresh() {
    return await this.drizzleConnection
      .select({
        hasFavicon: isNotNull(sources.faviconHash).mapWith(Boolean),
        homeUrl: sources.homeUrl,
        id: sources.id,
      })
      .from(sources)
      .where(
        and(
          gt(
            sources.lastSuccess,
            sql`NOW() - ${faviconGatherWindowMs} * INTERVAL '1 millisecond'`,
          ),
          ne(sources.kind, "email"),
        ),
      )
      .orderBy(isNotNull(sources.faviconHash), asc(sources.id));
  }

  public async updateFavicon(
    sourceId: number,
    favicon: Buffer,
    contentType: string,
  ) {
    await this.drizzleConnection
      .update(sources)
      .set({
        favicon: `data:${contentType};base64,${favicon.toString("base64")}`,
      })
      .where(eq(sources.id, sourceId));
  }

  public async getFavicon(sourceId: number) {
    const rows = await this.drizzleConnection.$client<
      { favicon: null | string }[]
    >`SELECT favicon FROM sources WHERE id = ${sourceId} LIMIT 1`;
    return rows[0]?.favicon ?? null;
  }

  public async getSourcesToProcess() {
    return await this.drizzleConnection
      .select({ id: sources.id })
      .from(sources)
      .where(
        or(
          and(
            eq(sources.kind, "feed"),
            or(
              lte(sources.notBefore, sql`NOW()`),
              lt(
                sources.lastAttempt,
                sql`NOW() - ${longestSilenceMs} * INTERVAL '1 millisecond'`,
              ),
            ),
          ),
          and(
            eq(sources.kind, "websub"),
            or(
              isNull(sources.lastAttempt),
              lt(
                sources.lastAttempt,
                sql`NOW() - ${webSubFallbackPollMs} * INTERVAL '1 millisecond'`,
              ),
            ),
          ),
        ),
      )
      .orderBy(sql`${sources.lastAttempt} ASC NULLS FIRST`)
      .limit(gatherBatchLimit);
  }

  public async listAllSources(
    sortBy: SourceSort,
    order: "asc" | "desc",
  ): Promise<AdminSourceRow[]> {
    const client = this.drizzleConnection.$client;
    if (sortBy === "createdAt" && order === "asc") {
      return await client<AdminSourceRow[]>`
        SELECT
          s.created_at AS "createdAt",
          s.home_url AS "homeUrl",
          s.id AS "id",
          s.last_attempt AS "lastAttempt",
          s.last_fetch_trigger AS "lastFetchTrigger",
          s.last_success AS "lastSuccess",
          s.recent_failure_details AS "recentFailureDetails",
          s.recent_failures AS "recentFailures",
          COALESCE(sc.count, 0) AS "subscriberCount",
          s.url AS "url",
          s.websub_status AS "websubStatus"
        FROM sources s
        LEFT JOIN (
          SELECT COUNT(*)::int AS count, source_id
          FROM user_sources
          GROUP BY source_id
        ) sc ON sc.source_id = s.id
        ORDER BY s.created_at ASC, s.id ASC
      `;
    }
    const orderClause = sourceSortOrderSql[sortBy][order];
    return await client.unsafe<AdminSourceRow[]>(`
      SELECT
        s.created_at AS "createdAt",
        s.home_url AS "homeUrl",
        s.id AS "id",
        s.last_attempt AS "lastAttempt",
        s.last_fetch_trigger AS "lastFetchTrigger",
        s.last_success AS "lastSuccess",
        s.recent_failure_details AS "recentFailureDetails",
        s.recent_failures AS "recentFailures",
        COALESCE(sc.count, 0) AS "subscriberCount",
        s.url AS "url",
        s.websub_status AS "websubStatus"
      FROM sources s
      LEFT JOIN (
        SELECT COUNT(*)::int AS count, source_id
        FROM user_sources
        GROUP BY source_id
      ) sc ON sc.source_id = s.id
      ORDER BY ${orderClause}
    `);
  }

  public async deleteSource(id: number) {
    await this.drizzleConnection.delete(sources).where(eq(sources.id, id));
  }

  public async updateSourceUrl(
    oldUrl: string,
    newUrl: string,
  ): Promise<SourceUrlUpdateResult> {
    try {
      const updated = await this.drizzleConnection
        .update(sources)
        .set({
          notBefore: sql`CASE WHEN ${sources.recentFailures} > 0 THEN NOW() ELSE ${sources.notBefore} END`,
          recentFailureDetails: "",
          recentFailures: 0,
          url: newUrl,
        })
        .where(eq(sources.url, oldUrl))
        .returning({ id: sources.id });
      return updated.length > 0 ? "updated" : "not-found";
    } catch (error) {
      if (hasSqlState(error, "23505")) return "conflict";
      throw error;
    }
  }

  public async canSkipUnchangedBody(
    sourceId: number,
    throttleHours: number,
  ): Promise<boolean> {
    const [row] = await this.drizzleConnection
      .select({
        canSkip: sql<boolean>`
          MAX(${articles.lastSeenInFeedAt}) IS NOT NULL
          AND MAX(${articles.lastSeenInFeedAt}) >= GREATEST(
            NOW() - ${throttleHours} * INTERVAL '1 hour',
            COALESCE(
              (SELECT MAX(${userSources.createdAt}) FROM ${userSources} WHERE ${userSources.sourceId} = ${sourceId}),
              '-infinity'::timestamptz
            )
          )
        `,
      })
      .from(articles)
      .where(eq(articles.sourceId, sourceId));
    return row?.canSkip === true;
  }

  public async successSource(
    sourceId: number,
    {
      bodyHash,
      cached,
      homeUrl,
      notBefore,
      trigger,
    }: {
      bodyHash?: null | string | undefined;
      cached: boolean;
      homeUrl?: string | undefined;
      notBefore?: Date | undefined;
      trigger: FetchTrigger;
    },
  ) {
    await this.drizzleConnection
      .update(sources)
      .set({
        ...(bodyHash === undefined ? {} : { lastBodyHash: bodyHash }),
        ...(homeUrl === undefined ? {} : { homeUrl }),
        lastAttempt: sql`NOW()`,
        lastFetchTrigger: trigger,
        lastSuccess: sql`NOW()`,
        notBefore: clampToPollFloor(notBefore, Date.now()),
        recentFailureDetails: cached ? "cached" : "not cached",
        recentFailures: 0,
      })
      .where(eq(sources.id, sourceId));
  }

  public async postponeSource(sourceId: number, until: number) {
    await this.drizzleConnection
      .update(sources)
      .set({ notBefore: new Date(until) })
      .where(eq(sources.id, sourceId));
  }

  public async failSource(sourceId: number, reason = "", gone = false) {
    const failures = sql`LEAST(${sources.recentFailures} + 1, ${failureBackoffMaxSteps})`;
    const backoffMs = sql`${pollFloorMs} * ${failures} * ${failures}`;
    const waitMs = gone
      ? sql`CASE WHEN ${sources.recentFailures} > 0 THEN ${goneRetryMs}::integer ELSE ${pollFloorMs}::integer END`
      : backoffMs;
    await this.drizzleConnection
      .update(sources)
      .set({
        lastAttempt: new Date(),
        notBefore: sql`NOW() + (${waitMs}) * INTERVAL '1 millisecond'`,
        recentFailureDetails: reason,
        recentFailures: sql`${sources.recentFailures} + 1`,
      })
      .where(eq(sources.id, sourceId));
  }
}
