import { SQL } from "bun";
import { fileURLToPath } from "node:url";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";
import { migrateDatabase } from "../migrator.ts";

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);

let truncateEveryTable: string | undefined;

export async function resetDisposableDatabase(): Promise<void> {
  const databaseUrl = requireDisposableDatabaseUrl();
  const client = new SQL(databaseUrl);
  try {
    if (truncateEveryTable !== undefined) {
      await client.unsafe(truncateEveryTable);
      return;
    }
    await client`DROP SCHEMA IF EXISTS "drizzle" CASCADE`;
    await client`DROP SCHEMA IF EXISTS "public" CASCADE`;
    await client`CREATE SCHEMA "public"`;
    await migrateDatabase(databaseUrl, migrationsFolder);
    const [row] = await client<{ tables: string }[]>`
      SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') AS tables
      FROM pg_tables WHERE schemaname = 'public'`;
    if (!row?.tables) throw new Error("The migrations created no tables");
    truncateEveryTable = `TRUNCATE ${row.tables} RESTART IDENTITY CASCADE`;
  } finally {
    await client.close();
  }
}
