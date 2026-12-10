import { and, eq, notExists } from "drizzle-orm";
import type { DatabaseConnection } from "#platform/db/connection.ts";
import { userFolders } from "#platform/db/schemas/user-folders.ts";
import { userSources } from "#platform/db/schemas/user-sources.ts";

type UserFolderRow = {
  createdAt: Date;
  id: number;
  name: string;
  updatedAt: Date;
  userId: number;
};

export class FoldersDataService {
  constructor(private readonly drizzleConnection: DatabaseConnection) {}

  public async createFolder(userId: number, name: string) {
    const [folder] = await this.drizzleConnection
      .insert(userFolders)
      .values({ name, userId })
      .returning();
    if (!folder) throw new Error("couldn't create folder");
    return folder;
  }

  public async getUserFolders(userId: number): Promise<UserFolderRow[]> {
    return await this.drizzleConnection.$client<UserFolderRow[]>`
      SELECT
        created_at AS "createdAt",
        id AS "id",
        name AS "name",
        updated_at AS "updatedAt",
        user_id AS "userId"
      FROM user_folders
      WHERE user_id = ${userId}
      ORDER BY name
    `;
  }

  public async renameFolder(userId: number, folderId: number, name: string) {
    return (
      await this.drizzleConnection
        .update(userFolders)
        .set({ name })
        .where(
          and(eq(userFolders.id, folderId), eq(userFolders.userId, userId)),
        )
        .returning({ id: userFolders.id })
    ).at(0);
  }

  public async removeEmptyUserFolder(
    userId: number,
    folderId: number,
  ): Promise<"not-empty" | "not-found" | "removed"> {
    const removed = await this.drizzleConnection
      .delete(userFolders)
      .where(
        and(
          eq(userFolders.id, folderId),
          eq(userFolders.userId, userId),
          notExists(
            this.drizzleConnection
              .select({ id: userSources.id })
              .from(userSources)
              .where(eq(userSources.parentId, folderId)),
          ),
        ),
      )
      .returning({ id: userFolders.id });
    if (removed.length > 0) return "removed";

    const [existing] = await this.drizzleConnection
      .select({ id: userFolders.id })
      .from(userFolders)
      .where(and(eq(userFolders.id, folderId), eq(userFolders.userId, userId)))
      .limit(1);
    return existing ? "not-empty" : "not-found";
  }
}
