import { expect, test } from "bun:test";
import { SQL } from "bun";
import { requireDisposableDatabaseUrl } from "#platform/db/__tests__/disposable-database-url.ts";
import { resetDisposableDatabase } from "../../../__tests__/reset-disposable-database.ts";

test("enum columns take their listed values and refuse any other", async () => {
  const client = new SQL(requireDisposableDatabaseUrl());
  try {
    await resetDisposableDatabase();
    await client`INSERT INTO sources (url, home_url) VALUES ('https://a.test/feed', 'https://a.test')`;
    await client`INSERT INTO users (email, name, password) VALUES ('a@example.test', 'a', 'x')`;

    for (const [table, column, values] of [
      ["sources", "kind", ["feed", "email", "websub"]],
      [
        "sources",
        "last_fetch_trigger",
        ["poll", "manual", "websub-push", "email", null],
      ],
      ["sources", "websub_status", ["none", "pending", "verified", "failed"]],
      ["users", "status", ["active", "inactive"]],
    ] as const) {
      const store = (value: null | string) =>
        client`UPDATE ${client(table)} SET ${client(column)} = ${value}`.execute();
      // eslint-disable-next-line no-await-in-loop -- Sequential assertions.
      for (const value of values) await store(value);
      // eslint-disable-next-line no-await-in-loop -- Sequential assertions.
      await expect(store("bogus")).rejects.toThrow(`${table}_${column}_valid`);
    }
  } finally {
    await client.close();
  }
});
