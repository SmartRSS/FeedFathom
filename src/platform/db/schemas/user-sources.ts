import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core";
import { sources } from "#platform/db/schemas/sources.ts";
import { userFolders } from "#platform/db/schemas/user-folders.ts";
import { users } from "#platform/db/schemas/users.ts";

export const userSources = pgTable(
  "user_sources",
  {
    id: serial("id").primaryKey(),
    initializedAt: timestamp("initialized_at", { withTimezone: true }),
    initializationOwner: varchar("initialization_owner"),
    initializationSnapshot: text("initialization_snapshot"),
    initializingAt: timestamp("initializing_at", { withTimezone: true }),
    name: varchar("name").notNull(),
    parentId: integer("parent_id"),
    sourceId: integer("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`'1970-01-01 00:00:00+00'::timestamptz`),
    unreadCount: integer("unread_count").notNull().default(0),
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      columns: [table.parentId, table.userId],
      foreignColumns: [userFolders.id, userFolders.userId],
      name: "user_sources_own_folder_fk",
    }),
    unique().on(table.userId, table.sourceId),
    index("user_sources_source_id_idx").on(table.sourceId),
    index("user_sources_parent_id_idx")
      .on(table.parentId)
      .where(sql`${table.parentId} IS NOT NULL`),
    index("user_sources_user_parent_idx")
      .on(table.userId, table.parentId)
      .where(sql`${table.parentId} IS NOT NULL`),
  ],
);
