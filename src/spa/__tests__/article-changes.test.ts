import { expect, test } from "bun:test";
import type { ArticleSummary, TreeNode } from "#shared/contracts/responses.ts";
import {
  ArticleChanges,
  withChangedCounts,
  withChangedRows,
} from "../article-changes.ts";

const row = (id: number, read = false): ArticleSummary => ({
  author: "",
  id,
  publishedAt: "2026-01-01T00:00:00Z",
  read,
  sourceId: 1,
  title: `Article ${id}`,
  url: "",
});
const source = (
  unreadCount: number,
  pausedUntil: string | null = null,
): TreeNode => ({
  favicon: null,
  homeUrl: "",
  kind: "feed",
  name: "Feed",
  pausedUntil,
  type: "source",
  uid: "1",
  unreadCount,
  xmlUrl: "",
});
const change = (result: "read" | "removed" | "unread", ids = [1]) => ({
  ids,
  result,
  sourceUids: ["1"],
});

test("a read sees changes pending, started and settled during it, but not failed ones", async () => {
  const changes = new ArticleChanges();
  await changes.track(change("removed", [9]), Promise.resolve());
  const pending = Promise.withResolvers<void>();
  const tracked = changes.track(change("removed", [1]), pending.promise);
  await changes.watchDuring(async (watch) => {
    await changes.track(change("removed", [2]), Promise.resolve());
    await changes
      .track(change("removed", [3]), Promise.reject(new Error("offline")))
      .catch(() => undefined);
    pending.resolve();
    await tracked;
    const rows = [row(1), row(2), row(3), row(9)];
    expect(withChangedRows(rows, watch, "all")).toEqual([row(3), row(9)]);
  });
});

test("the last mark decides whether a row shows, and how", () => {
  const marks = new Set([change("read"), change("unread")]);
  expect(withChangedRows([row(1, true)], marks, "unread")).toEqual([row(1)]);
  expect(withChangedRows([row(1, true)], marks, "read")).toEqual([]);
  const read = new Set([change("read")]);
  expect(withChangedRows([row(1)], read, "all")).toEqual([row(1, true)]);
});

test("a changed feed keeps its shown count unless its snooze changed", () => {
  const watch = new Set([change("read")]);
  const later = "2030-01-01T00:00:00Z";
  expect(withChangedCounts([source(60)], [source(59)], watch)).toEqual([
    source(59),
  ]);
  expect(withChangedCounts([source(0, later)], [source(59)], watch)).toEqual([
    source(0, later),
  ]);
  expect(withChangedCounts([source(60)], [source(59)], new Set())).toEqual([
    source(60),
  ]);
});
