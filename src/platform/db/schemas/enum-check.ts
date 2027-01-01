import { sql } from "drizzle-orm";
import { type AnyPgColumn, check } from "drizzle-orm/pg-core";

export const enumCheck = (
  name: string,
  column: AnyPgColumn,
  values: readonly string[],
) =>
  check(
    name,
    sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`,
  );
