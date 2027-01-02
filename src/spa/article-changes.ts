import type { ArticleSummary, TreeNode } from "#shared/contracts/responses.ts";
import type { ArticleFilter } from "./article-list.ts";
import { sourcesIn, withUnreadCounts } from "./feed-tree.ts";

type ArticleChange = {
  ids: readonly number[];
  result: "read" | "removed" | "unread";
  sourceUids: readonly string[];
};

export type ChangeWatch = ReadonlySet<ArticleChange>;

export class ArticleChanges {
  readonly #pending = new Map<ArticleChange, Promise<unknown>>();
  readonly #watches = new Set<Set<ArticleChange>>();

  async track<T>(change: ArticleChange, request: Promise<T>): Promise<T> {
    this.#pending.set(change, request);
    for (const watch of this.#watches) watch.add(change);
    try {
      return await request;
    } catch (cause) {
      for (const watch of this.#watches) watch.delete(change);
      throw cause;
    } finally {
      this.#pending.delete(change);
    }
  }

  async watchDuring<T>(read: (watch: ChangeWatch) => Promise<T>): Promise<T> {
    const watch = new Set(this.#pending.keys());
    this.#watches.add(watch);
    try {
      return await read(watch);
    } finally {
      this.#watches.delete(watch);
    }
  }

  async marksSettled(result: ArticleFilter): Promise<void> {
    const marks = [...this.#pending].filter(
      ([change]) => change.result === result,
    );
    await Promise.allSettled(marks.map(([, request]) => request));
  }
}

export function withChangedRows(
  rows: ArticleSummary[],
  watch: ChangeWatch,
  filter: ArticleFilter,
): ArticleSummary[] {
  if (watch.size === 0) return rows;
  const results = new Map<number, ArticleChange["result"]>();
  for (const { ids, result } of watch)
    for (const id of ids) results.set(id, result);
  return rows.flatMap((row) => {
    const result = results.get(row.id);
    if (result === undefined) return [row];
    if (result === "removed") return [];
    if (filter !== "all" && filter !== result) return [];
    return [{ ...row, read: result === "read" }];
  });
}

export function withChangedCounts(
  loaded: TreeNode[],
  shown: TreeNode[],
  watch: ChangeWatch,
): TreeNode[] {
  if (watch.size === 0) return loaded;
  const changed = new Set([...watch].flatMap(({ sourceUids }) => sourceUids));
  const before = new Map(
    sourcesIn(shown).map((source) => [source.uid, source]),
  );
  const counts = new Map<string, number>();
  for (const { pausedUntil, uid } of sourcesIn(loaded)) {
    const source = before.get(uid);
    if (source && changed.has(uid) && source.pausedUntil === pausedUntil)
      counts.set(uid, source.unreadCount);
  }
  return withUnreadCounts(loaded, counts);
}
