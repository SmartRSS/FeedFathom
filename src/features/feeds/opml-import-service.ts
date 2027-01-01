import { eq, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import type { OpmlNode, OpmlSource } from "#features/feeds/opml-types.ts";
import type * as schema from "#platform/db/schema.ts";
import type { UserEventPublisher } from "#platform/user-events.ts";
import { userFolders } from "#platform/db/schemas/user-folders.ts";
import { userSources } from "#platform/db/schemas/user-sources.ts";
import type { SourceJobs } from "#features/feeds/source-jobs.ts";
import {
  inInsertBatches,
  type SourcesDataService,
} from "#features/feeds/source-data-service.ts";

type ImportPlan = {
  folderNames: string[];
  subscriptions: { folderName: null | string; source: OpmlSource }[];
};

const sourcesOf = (nodes: readonly OpmlNode[]): OpmlSource[] =>
  nodes.flatMap((node) =>
    node.type === "folder" ? sourcesOf(node.children) : [node],
  );

const sourcesInUrlOrder = (tree: readonly OpmlNode[]): OpmlSource[] =>
  [...Map.groupBy(sourcesOf(tree), (source) => source.xmlUrl).values()]
    .flatMap(([first]) => (first ? [first] : []))
    .toSorted((left, right) => (left.xmlUrl < right.xmlUrl ? -1 : 1));

function planImport(tree: readonly OpmlNode[]): ImportPlan {
  const folderNames = new Set<string>();
  const subscriptions: ImportPlan["subscriptions"] = [];
  const visit = (nodes: readonly OpmlNode[], folderName: null | string) => {
    for (const node of nodes) {
      if (node.type === "source") {
        subscriptions.push({ folderName, source: node });
        continue;
      }
      folderNames.add(node.name);
      visit(node.children, node.name);
    }
  };
  visit(tree, null);
  return { folderNames: [...folderNames], subscriptions };
}

export class OpmlImportService {
  constructor(
    private readonly drizzleConnection: BunSQLDatabase<typeof schema>,
    private readonly sourceJobs: Pick<SourceJobs, "fetchSubscribed">,
    private readonly sourcesDataService: Pick<SourcesDataService, "addSources">,
    private readonly userEventPublisher?: Pick<UserEventPublisher, "publish">,
  ) {}

  public async insertTree(userId: number, tree: OpmlNode[]) {
    const { folderNames, subscriptions } = planImport(tree);
    const sourceIds = await this.drizzleConnection.transaction(
      async (transaction) => {
        await transaction.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`feedfathom:opml:${userId}`}, 0))`,
        );

        const existingFolders = await transaction
          .select({ id: userFolders.id, name: userFolders.name })
          .from(userFolders)
          .where(eq(userFolders.userId, userId))
          .orderBy(userFolders.id);
        const foldersByName = new Map(
          existingFolders
            .toReversed()
            .map((folder) => [folder.name, folder.id]),
        );

        const sourceIdsByUrl = await this.sourcesDataService.addSources(
          sourcesInUrlOrder(tree).map(({ homeUrl, xmlUrl }) => ({
            homeUrl,
            url: xmlUrl,
          })),
          transaction,
        );

        /* eslint-disable no-await-in-loop -- One transaction runs one statement at a time. */
        const newFolders = folderNames
          .filter((name) => !foldersByName.has(name))
          .map((name) => ({ name, userId }));
        for (const batch of inInsertBatches(newFolders)) {
          const created = await transaction
            .insert(userFolders)
            .values(batch)
            .returning({ id: userFolders.id, name: userFolders.name });
          for (const folder of created)
            foldersByName.set(folder.name, folder.id);
        }

        const rows = subscriptions.map(({ folderName, source }) => {
          const sourceId = sourceIdsByUrl.get(source.xmlUrl);
          const parentId =
            folderName === null ? null : foldersByName.get(folderName);
          if (sourceId === undefined || parentId === undefined)
            throw new Error("OPML source or folder was not stored");
          return {
            createdAt: sql`NOW()`,
            initializedAt: sql`NOW()`,
            name: source.name,
            parentId,
            sourceId,
            userId,
          };
        });
        const subscribed: number[] = [];
        for (const batch of inInsertBatches(rows)) {
          const created = await transaction
            .insert(userSources)
            .values(batch)
            .onConflictDoNothing({
              target: [userSources.sourceId, userSources.userId],
            })
            .returning({ sourceId: userSources.sourceId });
          subscribed.push(...created.map((row) => row.sourceId));
        }
        /* eslint-enable no-await-in-loop */
        return subscribed;
      },
    );

    if (sourceIds.length > 0) this.userEventPublisher?.publish(userId);
    await this.sourceJobs.fetchSubscribed(sourceIds);
  }
}
