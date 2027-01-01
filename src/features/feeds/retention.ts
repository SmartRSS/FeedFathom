import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  lt,
  min,
  ne,
  not,
  notExists,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import type { AppConfig } from "#platform/config.ts";
import type * as schema from "#platform/db/schema.ts";
import { articles } from "#platform/db/schemas/articles.ts";
import { sessions } from "#platform/db/schemas/sessions.ts";
import { sources } from "#platform/db/schemas/sources.ts";
import { userArticles } from "#platform/db/schemas/user-articles.ts";
import { userSources } from "#platform/db/schemas/user-sources.ts";
import { users } from "#platform/db/schemas/users.ts";
import type { UserSourcesDataService } from "#features/feeds/user-source-data-service.ts";
import { webSubFallbackPollMs } from "#features/feeds/source-schedule-policy.ts";
import { subscriptionSeesArticle } from "#features/feeds/article-read-state.ts";

const goneFromFeedBufferFloorHours = 24;
const confirmedGoneFromFeedBuffer = sql`
  GREATEST(
    ${goneFromFeedBufferFloorHours} * INTERVAL '1 hour',
    10 * CASE ${sources.kind}
      WHEN 'websub' THEN ${webSubFallbackPollMs} * INTERVAL '1 millisecond'
      ELSE ${sources.notBefore} - ${sources.lastSuccess}
    END
  )
`;

export const lastSeenBumpThrottleHours = 1;

const emailRetentionDays = 90;

const subscriberlessGraceEnd = sql`NOW() - INTERVAL '1 day'`;
export const inSubscriberlessGrace = gt(
  sources.createdAt,
  subscriberlessGraceEnd,
);
export const hasSubscriber = (
  db: Pick<BunSQLDatabase<typeof schema>, "select">,
) =>
  exists(
    db
      .select({ id: userSources.id })
      .from(userSources)
      .where(eq(userSources.sourceId, sources.id)),
  );

const daysAgo = (days: number) => sql`NOW() - (${days} * INTERVAL '1 day')`;

export class RetentionService {
  constructor(
    private readonly drizzleConnection: BunSQLDatabase<typeof schema>,
    private readonly userSourcesDataService: Pick<
      UserSourcesDataService,
      "recomputeUnreadCounts"
    >,
    private readonly config: Pick<
      AppConfig,
      | "ARTICLE_STALE_AFTER_DAYS"
      | "USER_DORMANT_AFTER_DAYS"
      | "USER_EXPIRY_DAYS"
    >,
  ) {}

  public async prune() {
    const db = this.drizzleConnection;
    const {
      ARTICLE_STALE_AFTER_DAYS: articleStaleAfterDays,
      USER_DORMANT_AFTER_DAYS: userDormantAfterDays,
      USER_EXPIRY_DAYS: userExpiryDays,
    } = this.config;
    const prunedSourceIds = new Set<number>();
    const deleteArticles = async (ids: SQLWrapper) => {
      const removed = await db
        .delete(articles)
        .where(inArray(articles.id, ids))
        .returning({ sourceId: articles.sourceId });
      for (const row of removed) prunedSourceIds.add(row.sourceId);
    };
    if (userExpiryDays > 0) {
      const cutoff = new Date(Date.now() - userExpiryDays * 86_400_000);
      await db.execute(sql`
      UPDATE sources s SET reserved_by = (
        SELECT us.user_id FROM user_sources us
        JOIN users u ON u.id = us.user_id
        WHERE us.source_id = s.id AND u.last_seen_at >= ${cutoff}
        ORDER BY us.created_at, us.id
        LIMIT 1
      )
      FROM users owner
      WHERE owner.id = s.reserved_by AND owner.last_seen_at < ${cutoff}
        AND EXISTS (
          SELECT 1 FROM user_sources us
          JOIN users u ON u.id = us.user_id
          WHERE us.source_id = s.id AND u.last_seen_at >= ${cutoff}
        )
    `);
      await db.delete(users).where(lt(users.lastSeenAt, cutoff));
    }

    await db.delete(sessions).where(lt(sessions.expiresAt, sql`NOW()`));

    const subscriberless = and(
      not(inSubscriberlessGrace),
      exists(db.select({ id: userSources.id }).from(userSources)),
      not(hasSubscriber(db)),
    );

    const tombstone = and(
      isNotNull(sources.reservedBy),
      isNotNull(sources.lastSuccess),
    )!;
    await db.transaction(async (transaction) => {
      const orphans = await transaction
        .select({ id: sources.id })
        .from(sources)
        .where(and(subscriberless, not(tombstone)))
        .for("update", { skipLocked: true });
      await transaction.delete(sources).where(
        and(
          inArray(
            sources.id,
            orphans.map((orphan) => orphan.id),
          ),
          subscriberless,
        ),
      );
    });
    await db
      .delete(articles)
      .where(
        inArray(
          articles.sourceId,
          db
            .select({ id: sources.id })
            .from(sources)
            .where(and(subscriberless, tombstone)),
        ),
      );

    const earliestSubs = db
      .select({
        earliestSubscription: min(userSources.createdAt).as(
          "earliest_subscription",
        ),
        sourceId: userSources.sourceId,
      })
      .from(userSources)
      .groupBy(userSources.sourceId)
      .as("earliest_subs");

    const articlesBeforeSubscription = db
      .select({ id: articles.id })
      .from(articles)
      .innerJoin(earliestSubs, eq(articles.sourceId, earliestSubs.sourceId))
      .where(
        not(
          subscriptionSeesArticle(
            articles.lastSeenInFeedAt,
            earliestSubs.earliestSubscription,
          ),
        ),
      );

    await deleteArticles(articlesBeforeSubscription);

    const articlesUnreachableByAnyone = db
      .select({ id: articles.id })
      .from(articles)
      .innerJoin(sources, eq(sources.id, articles.sourceId))
      .where(
        and(
          isNotNull(sources.lastSuccess),
          ne(sources.kind, "email"),
          lt(
            articles.lastSeenInFeedAt,
            sql`${sources.lastSuccess} - ${confirmedGoneFromFeedBuffer}`,
          ),
          notExists(
            db
              .select({ id: userSources.id })
              .from(userSources)
              .where(
                and(
                  eq(userSources.sourceId, articles.sourceId),
                  subscriptionSeesArticle(
                    articles.lastSeenInFeedAt,
                    userSources.createdAt,
                  ),
                  notExists(
                    db
                      .select({ userId: userArticles.userId })
                      .from(userArticles)
                      .where(
                        and(
                          eq(userArticles.userId, userSources.userId),
                          eq(userArticles.sourceId, articles.sourceId),
                          eq(userArticles.guid, articles.guid),
                          isNotNull(userArticles.deletedAt),
                        ),
                      ),
                  ),
                ),
              ),
          ),
        ),
      );

    await deleteArticles(articlesUnreachableByAnyone);

    const emailArticlesPastRetention = db
      .select({ id: articles.id })
      .from(articles)
      .innerJoin(sources, eq(sources.id, articles.sourceId))
      .where(
        and(
          eq(sources.kind, "email"),
          lt(articles.lastSeenInFeedAt, daysAgo(emailRetentionDays)),
        ),
      );

    await deleteArticles(emailArticlesPastRetention);

    if (userDormantAfterDays > 0 && articleStaleAfterDays > 0) {
      const articlesOnlyDormantCouldSee = db
        .select({ id: articles.id })
        .from(articles)
        .where(
          and(
            lt(articles.lastSeenInFeedAt, daysAgo(articleStaleAfterDays)),
            notExists(
              db
                .select({ id: userSources.id })
                .from(userSources)
                .innerJoin(users, eq(users.id, userSources.userId))
                .where(
                  and(
                    eq(userSources.sourceId, articles.sourceId),
                    subscriptionSeesArticle(
                      articles.lastSeenInFeedAt,
                      userSources.createdAt,
                    ),
                    gt(users.lastSeenAt, daysAgo(userDormantAfterDays)),
                  ),
                ),
            ),
          ),
        );

      await deleteArticles(articlesOnlyDormantCouldSee);
    }

    await this.userSourcesDataService.recomputeUnreadCounts([
      ...prunedSourceIds,
    ]);
  }
}
