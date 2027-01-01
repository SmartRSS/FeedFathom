import {
  boolean,
  check,
  pgTable,
  serial,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { enumCheck } from "#platform/db/schemas/enum-check.ts";

const userStatuses = ["active", "inactive"] as const;

export const users = pgTable(
  "users",
  {
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    email: varchar("email").notNull().unique(),
    id: serial("id").primaryKey(),
    isAdmin: boolean("is_admin").notNull().default(false),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    name: varchar("name").notNull(),
    password: varchar("password").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    status: varchar("status", { enum: userStatuses })
      .notNull()
      .default("inactive"),
    activationToken: varchar("activation_token"),
    activationTokenExpiresAt: timestamp("activation_token_expires_at", {
      withTimezone: true,
    }),
    passwordResetTokenHash: varchar("password_reset_token_hash"),
    passwordResetTokenExpiresAt: timestamp("password_reset_token_expires_at", {
      withTimezone: true,
    }),
  },
  (table) => [
    check("users_email_lowercase", sql`${table.email} = lower(${table.email})`),
    enumCheck("users_status_valid", table.status, userStatuses),
    unique().on(table.activationToken),
    unique().on(table.passwordResetTokenHash),
  ],
);
