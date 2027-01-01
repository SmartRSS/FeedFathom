import { expect, test } from "bun:test";
import {
  createDrizzleConnection,
  sessionTimeouts,
} from "#platform/db/connection.ts";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";

test("PostgreSQL applies the session timeouts to a pooled connection", async () => {
  const { $client: client } = createDrizzleConnection(
    requireDisposableDatabaseUrl(),
    { connection: sessionTimeouts },
  );
  try {
    const [settings] = await client`SELECT
      current_setting('statement_timeout') AS statement,
      current_setting('idle_in_transaction_session_timeout') AS idle`;
    expect(settings).toEqual({ idle: "1min", statement: "1min" });
  } finally {
    await client.close();
  }
});
