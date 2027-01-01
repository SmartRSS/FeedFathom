import type { SQL } from "bun";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import type * as schema from "#platform/db/schema.ts";
import type { UserEventPublisher } from "#platform/user-events.ts";
import { isSnoozed } from "#shared/util/snooze.ts";
import type { Source } from "#platform/db/schemas/sources.ts";
import { userFolders } from "#platform/db/schemas/user-folders.ts";
import { userSources } from "#platform/db/schemas/user-sources.ts";
import { hasSqlState } from "#platform/db/connection.ts";
import type { SourcesDataService } from "#features/feeds/source-data-service.ts";

type SubscriptionResult = {
  initialized?: boolean;
  initializationSnapshot: null | string;
  source: Source;
  subscriptionCreatedAt: Date;
  subscriptionId: number;
};

const subscriptionOf = (userId: number, sourceId: number) =>
  and(eq(userSources.userId, userId), eq(userSources.sourceId, sourceId));

type UserSourceRow = {
  faviconFingerprint: null | string;
  homeUrl: string;
  id: number;
  kind: "email" | "feed" | "websub";
  lastSuccess: Date | null;
  name: string;
  parentId: null | number;
  pausedUntil: Date | null;
  recentFailureDetails: string;
  recentFailures: number;
  unreadArticlesCount: number;
  url: string;
};

export class UserSourcesDataService {
  constructor(
    private readonly drizzleConnection: BunSQLDatabase<typeof schema> & {
      $client: SQL;
    },
    private readonly sourcesDataService: Pick<
      SourcesDataService,
      "addSource" | "findSourceByUrl"
    >,
    private readonly userEventPublisher?: Pick<UserEventPublisher, "publish">,
  ) {}

  public async addSourceToUser(
    userId: number,
    sourcePayload: {
      initializationSnapshot?: null | string;
      name: string;
      parentId: null | number;
      url: string;
    } & (
      | {
          homeUrl: string;
          kind: "email";
          minted: boolean;
        }
      | { homeUrl?: string | undefined; kind?: "feed" }
    ),
  ): Promise<"refused" | SubscriptionResult | undefined> {
    if (!(await this.ownsFolder(userId, sourcePayload.parentId))) {
      console.error(
        `Subscription refused: folder ${sourcePayload.parentId} is not one of user ${userId}'s`,
      );
      return undefined;
    }
    try {
      return await this.subscribe(userId, sourcePayload);
    } catch (error) {
      if (!hasSqlState(error, "23503")) throw error;
      return await this.subscribe(userId, sourcePayload);
    }
  }

  private async subscribe(
    userId: number,
    sourcePayload: Parameters<UserSourcesDataService["addSourceToUser"]>[1],
  ): Promise<"refused" | SubscriptionResult> {
    let source: Source | undefined;
    if (sourcePayload.kind !== "email") {
      source = await this.sourcesDataService.addSource({
        homeUrl: sourcePayload.homeUrl,
        url: sourcePayload.url,
      });
    } else if (sourcePayload.minted) {
      source = await this.sourcesDataService.addSource({
        homeUrl: sourcePayload.homeUrl,
        kind: "email",
        reservedBy: userId,
        url: sourcePayload.url,
      });
    } else {
      source = await this.sourcesDataService.findSourceByUrl(sourcePayload.url);
    }
    if (!source) return "refused";
    if (
      source.kind === "email" &&
      source.reservedBy !== userId &&
      !(await this.isSubscribed(userId, source.id))
    )
      return "refused";

    const backdated = source.kind === "email" && source.reservedBy === userId;
    const inserted = (
      await this.drizzleConnection
        .insert(userSources)
        .values({
          createdAt: backdated ? source.createdAt : sql`NOW()`,
          initializationSnapshot: sourcePayload.initializationSnapshot ?? null,
          initializedAt: null,
          name: sourcePayload.name,
          parentId: sourcePayload.parentId,
          sourceId: source.id,
          userId,
        })
        .onConflictDoNothing({
          target: [userSources.sourceId, userSources.userId],
        })
        .returning()
    ).at(0);
    const userSource =
      inserted ??
      (
        await this.drizzleConnection
          .select()
          .from(userSources)
          .where(subscriptionOf(userId, source.id))
          .limit(1)
      ).at(0);

    if (!userSource)
      throw new Error("Subscription conflict resolved without a row");
    if (inserted && backdated)
      await this.recomputeUnreadCounts([source.id], userId);
    if (inserted) this.userEventPublisher?.publish(userId);

    return {
      initializationSnapshot: userSource.initializationSnapshot,
      initialized: userSource.initializedAt !== null,
      source,
      subscriptionCreatedAt: userSource.createdAt,
      subscriptionId: userSource.id,
    };
  }

  public async isSubscribed(userId: number, sourceId: number) {
    const rows = await this.drizzleConnection.$client<{ id: number }[]>`
      SELECT id FROM user_sources
      WHERE user_id = ${userId} AND source_id = ${sourceId}
      LIMIT 1
    `;
    return rows.length > 0;
  }

  public async withSubscriptionInitializationLease<T>(
    subscriptionId: number,
    work: () => Promise<T>,
  ): Promise<
    | { outcome: "already-initialized" }
    | { outcome: "claimed"; result: T }
    | { outcome: "in-progress" }
  > {
    const owner = Bun.randomUUIDv7();
    const claimed = await this.drizzleConnection
      .update(userSources)
      .set({ initializationOwner: owner, initializingAt: sql`NOW()` })
      .where(
        and(
          eq(userSources.id, subscriptionId),
          isNull(userSources.initializedAt),
          or(
            isNull(userSources.initializingAt),
            lt(userSources.initializingAt, sql`NOW() - INTERVAL '5 minutes'`),
          ),
        ),
      )
      .returning({ id: userSources.id });
    if (claimed.length === 0) {
      const row = (
        await this.drizzleConnection
          .select({ initializedAt: userSources.initializedAt })
          .from(userSources)
          .where(eq(userSources.id, subscriptionId))
          .limit(1)
      ).at(0);
      return {
        outcome: row?.initializedAt ? "already-initialized" : "in-progress",
      };
    }
    const ownedLease = and(
      eq(userSources.id, subscriptionId),
      eq(userSources.initializationOwner, owner),
      isNull(userSources.initializedAt),
    );
    try {
      const result = await work();
      const completed = await this.drizzleConnection
        .update(userSources)
        .set({
          initializationOwner: null,
          initializationSnapshot: null,
          initializedAt: sql`NOW()`,
          initializingAt: null,
        })
        .where(ownedLease)
        .returning({ id: userSources.id });
      if (completed.length === 0)
        throw new Error("Subscription initialization lease expired");
      return { outcome: "claimed", result };
    } catch (error) {
      await this.drizzleConnection
        .update(userSources)
        .set({ initializationOwner: null, initializingAt: null })
        .where(ownedLease);
      throw error;
    }
  }

  public async updateUserSource(
    userId: number,
    sourceId: number,
    changes: { name: string; parentId: null | number },
  ) {
    if (!(await this.ownsFolder(userId, changes.parentId))) return undefined;
    return (
      await this.drizzleConnection
        .update(userSources)
        .set({ name: changes.name, parentId: changes.parentId })
        .where(subscriptionOf(userId, sourceId))
        .returning({ id: userSources.sourceId })
    ).at(0);
  }

  private async ownsFolder(userId: number, folderId: null | number) {
    if (!folderId) return true;
    const owned = await this.drizzleConnection
      .select({ id: userFolders.id })
      .from(userFolders)
      .where(and(eq(userFolders.id, folderId), eq(userFolders.userId, userId)))
      .limit(1);
    return owned.length > 0;
  }

  public async removeSourceFromUser(userId: number, sourceId: number) {
    await this.drizzleConnection
      .delete(userSources)
      .where(subscriptionOf(userId, sourceId));
    this.userEventPublisher?.publish(userId);
  }

  public async setSourceSnooze(
    userId: number,
    sourceId: number,
    pausedUntil: Date | null,
  ) {
    const rows = await this.drizzleConnection.$client<
      { id: number; pausedUntil: Date | null }[]
    >`
      UPDATE user_sources
      SET paused_until = ${pausedUntil}
      WHERE user_id = ${userId} AND source_id = ${sourceId}
      RETURNING source_id AS "id", paused_until AS "pausedUntil"
    `;
    return rows[0];
  }

  public async getUserSourceIds(userId: number): Promise<number[]> {
    const rows = await this.drizzleConnection.$client<{ id: number }[]>`
      SELECT source_id AS "id"
      FROM user_sources
      WHERE user_id = ${userId}
    `;
    return rows.map((row) => row.id);
  }

  public async getUserSources(userId: number): Promise<UserSourceRow[]> {
    return await this.drizzleConnection.$client<UserSourceRow[]>`
      SELECT
        s.favicon_hash AS "faviconFingerprint",
        s.home_url AS "homeUrl",
        s.id AS "id",
        s.kind AS "kind",
        s.last_success AS "lastSuccess",
        us.name AS "name",
        us.parent_id AS "parentId",
        us.paused_until AS "pausedUntil",
        s.recent_failure_details AS "recentFailureDetails",
        s.recent_failures AS "recentFailures",
        us.unread_count AS "unreadArticlesCount",
        s.url AS "url"
      FROM user_sources us
      INNER JOIN sources s ON s.id = us.source_id
      WHERE us.user_id = ${userId}
      ORDER BY us.name
    `;
  }

  public async recomputeUnreadCounts(
    sourceIds: number[],
    userId?: number,
  ): Promise<Record<string, number> | undefined> {
    if (sourceIds.length === 0) return userId === undefined ? undefined : {};
    const rows = await this.drizzleConnection.$client.begin(async (client) => {
      const sourceIdArray = client.array(sourceIds, "int4");
      if (userId === undefined) {
        await client`
        SELECT id FROM user_sources
        WHERE source_id = ANY(${sourceIdArray})
        ORDER BY id
        FOR NO KEY UPDATE
      `;
        await client`
        UPDATE user_sources
        SET unread_count = (
          SELECT COUNT(*)
          FROM articles a
          LEFT JOIN user_articles ua
            ON ua.user_id = user_sources.user_id
           AND ua.source_id = a.source_id
           AND ua.guid = a.guid
          WHERE a.source_id = user_sources.source_id
            AND a.last_seen_in_feed_at >= user_sources.created_at
            AND (
              ua.user_id IS NULL
              OR (
                ua.deleted_at IS NULL
                AND (ua.read_at IS NULL OR a.updated_at > ua.read_at)
              )
            )
        )
        WHERE source_id = ANY(${sourceIdArray})
      `;
        return undefined;
      }
      await client`
      SELECT id FROM user_sources
      WHERE user_id = ${userId} AND source_id = ANY(${sourceIdArray})
      ORDER BY id
      FOR NO KEY UPDATE
    `;
      return await client<
        { pausedUntil: Date | null; sourceId: number; unreadCount: number }[]
      >`
      UPDATE user_sources
      SET unread_count = (
        SELECT COUNT(*)
        FROM articles a
        LEFT JOIN user_articles ua
          ON ua.user_id = ${userId}
         AND ua.source_id = a.source_id
         AND ua.guid = a.guid
        WHERE a.source_id = user_sources.source_id
          AND a.last_seen_in_feed_at >= user_sources.created_at
          AND (
            ua.user_id IS NULL
            OR (
              ua.deleted_at IS NULL
              AND (ua.read_at IS NULL OR a.updated_at > ua.read_at)
            )
          )
      )
      WHERE user_id = ${userId}
        AND source_id = ANY(${sourceIdArray})
      RETURNING
        paused_until AS "pausedUntil",
        source_id AS "sourceId",
        unread_count AS "unreadCount"
    `;
    });
    if (rows === undefined) return undefined;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[String(row.sourceId)] = isSnoozed(row.pausedUntil)
        ? 0
        : row.unreadCount;
    }
    return counts;
  }
}
