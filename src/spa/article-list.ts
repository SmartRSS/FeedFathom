import { createSignal, type Accessor } from "solid-js";
import { articleFilter } from "#shared/contracts/requests.ts";
import { articlePageSize } from "#shared/contracts/limits.ts";
import type { ArticleSummary } from "#shared/contracts/responses.ts";
import {
  withChangedRows,
  type ArticleChanges,
  type ChangeWatch,
} from "./article-changes.ts";
import { isEmptyFolder, type ListNode, type ListScope } from "./feed-tree.ts";

export type ArticleFilter = typeof articleFilter.infer;

export const isArticleFilter = (value: unknown): value is ArticleFilter =>
  articleFilter.allows(value);

export type Cursor = Pick<ArticleSummary, "id" | "publishedAt">;

type PageRequest = (
  scope: ListScope,
  cursor: Cursor | undefined,
  signal: AbortSignal,
) => Promise<ArticleSummary[]>;

const maximumRestoredPages = 5;

export function withRowsReturned(
  rows: readonly ArticleSummary[],
  before: readonly ArticleSummary[],
  returned: ReadonlySet<number>,
): ArticleSummary[] {
  const listed = new Set(rows.map(({ id }) => id));
  const returnedAbove = new Map<number, ArticleSummary[]>();
  let waiting: ArticleSummary[] = [];
  for (const row of before) {
    if (listed.has(row.id)) {
      returnedAbove.set(row.id, waiting);
      waiting = [];
    } else if (returned.has(row.id)) waiting.push(row);
  }
  const merged = rows.flatMap((row) => [
    ...(returnedAbove.get(row.id) ?? []),
    row,
  ]);
  const [last] = waiting;
  const older = last
    ? merged.findIndex(({ publishedAt }) => publishedAt < last.publishedAt)
    : -1;
  merged.splice(older === -1 ? merged.length : older, 0, ...waiting);
  return merged;
}

export const indexesOf = (
  rows: readonly ArticleSummary[],
  ids: ReadonlySet<number>,
): Set<number> =>
  new Set(rows.flatMap(({ id }, index) => (ids.has(id) ? [index] : [])));

export class ArticleList {
  readonly #request: PageRequest;
  readonly #changes: ArticleChanges;
  readonly #filter: Accessor<ArticleFilter>;
  readonly #rows = createSignal<ArticleSummary[]>([]);
  readonly #loading = createSignal(false);
  #controller = new AbortController();
  #scope: ListScope | undefined;
  #cursor: Cursor | undefined;
  #more = false;
  #withheld = new Set<number>();
  #loadingMore: AbortController | undefined;

  constructor(
    request: PageRequest,
    changes: ArticleChanges,
    filter: Accessor<ArticleFilter>,
  ) {
    this.#request = request;
    this.#changes = changes;
    this.#filter = filter;
  }

  readonly rows: Accessor<ArticleSummary[]> = () => this.#rows[0]();
  readonly loading: Accessor<boolean> = () => this.#loading[0]();

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  setRows(rows: ArticleSummary[]): void {
    this.#rows[1](rows);
  }

  withheld(ids: readonly number[]): boolean {
    return ids.some((id) => this.#withheld.has(id));
  }

  clear(): void {
    this.#start(undefined);
    this.#rows[1]([]);
    this.#loading[1](false);
  }

  load(
    scope: ListScope,
    restoreRows = 0,
  ): Promise<ArticleSummary[] | undefined> {
    return this.#changes.watchDuring((watch) =>
      this.#load(scope, restoreRows, watch),
    );
  }

  async #load(
    scope: ListScope,
    restoreRows: number,
    watch: ChangeWatch,
  ): Promise<ArticleSummary[] | undefined> {
    const { signal } = this.#start(scope);
    this.#loading[1](true);
    try {
      const wanted = Math.min(
        restoreRows,
        articlePageSize * maximumRestoredPages,
      );
      let page = await this.#request(scope, undefined, signal);
      const rows = [...page];
      while (
        rows.length < wanted &&
        page.length === articlePageSize &&
        !signal.aborted
      ) {
        // oxlint-disable-next-line no-await-in-loop -- each page's cursor is the previous page's last row
        page = await this.#request(scope, rows.at(-1), signal);
        rows.push(...page);
      }
      if (signal.aborted) return undefined;
      const shown = this.#withChanges(rows, watch);
      this.#rows[1](shown);
      this.#more = page.length === articlePageSize;
      this.#cursor = rows.at(-1);
      return shown;
    } catch (cause) {
      if (signal.aborted) return undefined;
      throw cause;
    } finally {
      if (!signal.aborted) this.#loading[1](false);
    }
  }

  loadMore(): Promise<number | undefined> {
    return this.#changes.watchDuring((watch) => this.#loadMore(watch));
  }

  async #loadMore(watch: ChangeWatch): Promise<number | undefined> {
    const scope = this.#scope;
    const cursor = this.#cursor;
    const controller = this.#controller;
    if (
      !scope ||
      !this.#more ||
      cursor === undefined ||
      this.#loadingMore === controller
    )
      return undefined;
    this.#loadingMore = controller;
    try {
      const page = await this.#request(scope, cursor, controller.signal);
      if (controller.signal.aborted) return undefined;
      this.#more = page.length === articlePageSize;
      this.#cursor = page.at(-1) ?? cursor;
      if (!page.length) return undefined;
      const shown = this.#withChanges(page, watch);
      this.#rows[1]((rows) => [...rows, ...shown]);
      return shown.length;
    } catch (cause) {
      if (controller.signal.aborted) return undefined;
      throw cause;
    } finally {
      if (this.#loadingMore === controller) this.#loadingMore = undefined;
    }
  }

  #withChanges(rows: ArticleSummary[], watch: ChangeWatch): ArticleSummary[] {
    const shown = withChangedRows(rows, watch, this.#filter());
    const ids = new Set(shown.map(({ id }) => id));
    for (const { id } of rows) if (!ids.has(id)) this.#withheld.add(id);
    return shown;
  }

  #start(scope: ListScope | undefined): AbortController {
    this.#controller.abort();
    this.#controller = new AbortController();
    this.#scope = scope;
    this.#more = false;
    this.#cursor = undefined;
    this.#withheld = new Set();
    return this.#controller;
  }
}

export type EmptyListState =
  | "caughtUp"
  | "emptyFolder"
  | "failing"
  | "feedsFailed"
  | "noMatches"
  | "pickFeed";

export function emptyListState(state: {
  failed: boolean;
  feedsFailed: boolean;
  loading: boolean;
  rows: number;
  searching: boolean;
  selected: ListNode | undefined;
  signedIn: boolean;
}): EmptyListState | undefined {
  if (state.loading || state.failed || state.rows > 0) return undefined;
  if (state.searching) return "noMatches";
  const node = state.selected;
  if (node?.type === "source" && node.failing) return "failing";
  if (isEmptyFolder(node)) return "emptyFolder";
  if (node) return "caughtUp";
  if (state.signedIn) return "pickFeed";
  return state.feedsFailed ? "feedsFailed" : undefined;
}
