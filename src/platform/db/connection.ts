import { SQL } from "bun";
import { type BunSQLDatabase, drizzle } from "drizzle-orm/bun-sql";
import type { AppConfig } from "#platform/config.ts";
import * as schema from "#platform/db/schema.ts";
import journal from "../../../drizzle/meta/_journal.json";

export type DatabaseConnection = BunSQLDatabase<typeof schema> & {
  $client: SQL;
};

export const sessionTimeouts = {
  idle_in_transaction_session_timeout: "60s",
  statement_timeout: "60s",
};

export function createDrizzleConnection(
  databaseUrl: AppConfig["DATABASE_URL"],
  {
    connection,
    max,
    client = new SQL(databaseUrl, {
      idleTimeout: 360,
      ...(connection === undefined ? {} : { connection }),
      ...(max === undefined ? {} : { max }),
      maxLifetime: 1_800,
    }),
  }: {
    client?: SQL;
    connection?: Record<string, string>;
    max?: number;
  } = {},
): DatabaseConnection {
  return drizzle(client, { schema });
}

export const hasSqlState = (
  error: unknown,
  state: "23503" | "23505" | "55P03",
  depth = 0,
): boolean => {
  if (typeof error !== "object" || error === null || depth > 3) return false;
  const code = "code" in error ? error.code : undefined;
  const errno = "errno" in error ? error.errno : undefined;
  if (code === state || errno === state) return true;
  return "cause" in error && hasSqlState(error.cause, state, depth + 1);
};

const latestMigration = Math.max(...journal.entries.map((entry) => entry.when));

const notReadyCodes = new Set([
  "42P01",
  "57P03",
  "ERR_POSTGRES_CONNECTION_CLOSED",
  "ERR_POSTGRES_CONNECTION_REFUSED",
  "ERR_POSTGRES_CONNECTION_TIMEOUT",
]);

export function isNotReady(error: unknown) {
  return (
    error instanceof SQL.PostgresError &&
    (notReadyCodes.has(error.code) || notReadyCodes.has(error.errno ?? ""))
  );
}

export async function waitForMigration(
  client: SQL,
  appliedAt: number = latestMigration,
  intervalMs = 1_000,
) {
  for (let attempt = 0; ; attempt++) {
    const applied =
      // eslint-disable-next-line no-await-in-loop -- Polling is sequential by nature.
      await client`SELECT EXISTS (
          SELECT 1
          FROM "drizzle"."__drizzle_migrations"
          WHERE "created_at" = ${appliedAt}
        ) AS "applied"`
        .then(([row]: { applied: boolean }[]) => row?.applied ?? false)
        .catch((error: unknown) => {
          if (isNotReady(error)) return false;
          throw error;
        });
    if (applied) return;
    if (attempt % 30 === 0)
      console.log(`Waiting for migration ${appliedAt} to be applied`);
    // eslint-disable-next-line no-await-in-loop -- Polling is sequential by nature.
    await Bun.sleep(intervalMs);
  }
}
