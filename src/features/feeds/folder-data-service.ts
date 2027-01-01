import { and, eq, sql } from "drizzle-orm";
import {
  type DatabaseConnection,
  hasSqlState,
} from "#platform/db/connection.ts";
import { userFolders } from "#platform/db/schemas/user-folders.ts";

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
        .set({ name, updatedAt: sql`NOW()` })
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
    try {
      const removed = await this.drizzleConnection
        .delete(userFolders)
        .where(
          and(eq(userFolders.id, folderId), eq(userFolders.userId, userId)),
        )
        .returning({ id: userFolders.id });
      return removed.length > 0 ? "removed" : "not-found";
    } catch (error) {
      if (hasSqlState(error, "23503")) return "not-empty";
      throw error;
    }
  }
}
