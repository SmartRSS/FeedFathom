import type { Server } from "bun";
import { Elysia } from "elysia";
import {
  articleQuery,
  articlesRequest,
  createFolderRequest,
  readArticlesRequest,
  removeArticlesRequest,
  removeFolderRequest,
  removeSourceRequest,
  snoozeSourceRequest,
  updateFolderRequest,
  updateSourceRequest,
} from "#shared/contracts/requests.ts";
import {
  articleResponse,
  articlesResponse,
  folderResponse,
  foldersResponse,
  removedArticlesResponse,
  removedIdResponse,
  snoozedSourceResponse,
  treeResponse,
  updatedFolderResponse,
  updatedSourceResponse,
} from "#shared/contracts/responses.ts";
import {
  deleteTraceHeader,
  replayHeader,
  unreadCountsHeader,
} from "#shared/contracts/headers.ts";
import { todayWindowHours } from "#shared/contracts/limits.ts";
import { safeArticleUrl } from "#shared/util/safe-url.ts";
import { isSnoozed } from "#shared/util/snooze.ts";
import { json, jsonError } from "#platform/http/json.ts";
import {
  type AuthedUser,
  createAuthPlugin,
  userFor,
} from "#features/auth/session-plugin.ts";
import { sanitizerVersion } from "#features/feeds/extract-article.ts";
import { groupByFolder } from "#features/feeds/folder-tree.ts";
import type * as auth from "#features/auth/services.ts";
import type * as feeds from "#features/feeds/services.ts";
import type * as reader from "#features/reader/services.ts";

export type ReaderRouteServices = Pick<typeof auth, "usersDataService"> &
  Pick<
    typeof feeds,
    | "articlesDataService"
    | "feedRequests"
    | "foldersDataService"
    | "userSourcesDataService"
  > &
  Pick<typeof reader, "articleEventHub">;

const failingAfter = 2;

export async function getTreeHandler(
  { user }: { user: AuthedUser },
  {
    foldersDataService,
    userSourcesDataService,
  }: Pick<typeof feeds, "foldersDataService" | "userSourcesDataService">,
) {
  const [sources, folders] = await Promise.all([
    userSourcesDataService.getUserSources(user.id),
    foldersDataService.getUserFolders(user.id),
  ]);
  const { children, roots } = groupByFolder(sources, (source) => {
    const snoozed = isSnoozed(source.pausedUntil);
    return {
      failing:
        source.recentFailures >= failingAfter
          ? {
              lastSuccess: source.lastSuccess?.toJSON() ?? null,
              reason: source.recentFailureDetails ?? "",
            }
          : null,
      favicon: source.faviconFingerprint
        ? `/api/favicon/${source.id}?v=${source.faviconFingerprint}`
        : null,
      homeUrl: source.homeUrl,
      kind: source.kind,
      name: source.name,
      pausedUntil: source.pausedUntil?.toJSON() ?? null,
      type: "source" as const,
      uid: source.id.toString(),
      unreadCount: snoozed ? 0 : source.unreadArticlesCount,
      xmlUrl: source.url,
    };
  });
  return json(treeResponse, {
    tree: [
      ...folders.map((folder) => ({
        children: children.get(folder.id) ?? [],
        name: folder.name,
        type: "folder" as const,
        uid: folder.id.toString(),
      })),
      ...roots,
    ],
  });
}
const heartbeatMs = 25_000;
const encoder = new TextEncoder();
const heartbeatChunk = encoder.encode(": heartbeat\n\n");
const connectedChunk = encoder.encode("retry: 10000\n: connected\n\n");

type Every = (ms: number, tick: () => Promise<void> | void) => () => void;
const every: Every = (ms, tick) => {
  const id = setInterval(() => void tick(), ms);
  return () => clearInterval(id);
};

export async function getEventsHandler(
  {
    request,
    server,
    sid,
    user,
  }: {
    request: Request;
    server: null | Pick<Server<unknown>, "timeout">;
    sid: string;
    user: AuthedUser;
  },
  services: Pick<typeof auth, "usersDataService"> &
    Pick<typeof feeds, "userSourcesDataService"> &
    Pick<typeof reader, "articleEventHub">,
  schedule = every,
) {
  const { articleEventHub, userSourcesDataService } = services;
  let sourceIds = new Set(
    await userSourcesDataService.getUserSourceIds(user.id),
  );
  server?.timeout(request, 0);
  let stop: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>({
    cancel: () => stop?.(),
    start(controller) {
      let closed = false;
      let refreshing = false;
      let pendingRefresh = false;
      const sendBytes = (chunk: Uint8Array) => {
        if (!closed) controller.enqueue(chunk);
      };
      const send = (chunk: string) => {
        if (!closed) controller.enqueue(encoder.encode(chunk));
      };
      const end = () => {
        if (closed) return;
        stop?.();
        controller.close();
      };
      const refresh = async () => {
        if (closed) return;
        if (refreshing) {
          pendingRefresh = true;
          return;
        }
        refreshing = true;
        try {
          do {
            pendingRefresh = false;
            // oxlint-disable-next-line no-await-in-loop
            const current = await userFor(sid, services);
            if (closed) return;
            if (current?.id !== user.id) {
              end();
              return;
            }
            // oxlint-disable-next-line no-await-in-loop
            const ids = await userSourcesDataService.getUserSourceIds(user.id);
            if (closed) return;
            sourceIds = new Set(ids);
          } while (pendingRefresh);
        } catch (error) {
          console.error("Refreshing an event stream failed:", error);
        } finally {
          refreshing = false;
        }
      };
      const unlisten = articleEventHub.listen({
        onClose: end,
        onEvent: (event) => {
          if (sourceIds.has(event.sourceId))
            send(`data: ${JSON.stringify(event)}\n\n`);
        },
        onUserInvalidated: (userId) => {
          if (userId === user.id) void refresh();
        },
      });
      const stopHeartbeat = schedule(heartbeatMs, () =>
        sendBytes(heartbeatChunk),
      );
      stop = () => {
        if (closed) return;
        closed = true;
        unlisten();
        stopHeartbeat();
      };
      if (request.signal.aborted) {
        end();
        return;
      }
      request.signal.addEventListener("abort", end, { once: true });
      sendBytes(connectedChunk);
    },
  });
  return new Response(body, {
    headers: {
      "cache-control": "no-cache",
      "content-type": "text/event-stream",
      "x-accel-buffering": "no",
    },
  });
}
const MAX_TRACE_LOG_LENGTH = 4000;

export const createReaderRoutes = (services: ReaderRouteServices) => {
  const {
    articlesDataService,
    feedRequests,
    foldersDataService,
    userSourcesDataService,
  } = services;
  const withUnreadCounts = async (
    { articleIds, sourceIds }: { articleIds: number[]; sourceIds: number[] },
    userId: number,
  ) => {
    const unreadCounts = await userSourcesDataService.recomputeUnreadCounts(
      sourceIds,
      userId,
    );
    const response = json(removedArticlesResponse, articleIds);
    if (unreadCounts !== undefined)
      response.headers.set(unreadCountsHeader, JSON.stringify(unreadCounts));
    return response;
  };
  return new Elysia()
    .use(createAuthPlugin(services))
    .get("/api/tree", (ctx) => getTreeHandler(ctx, services))
    .get("/api/events", (ctx) => getEventsHandler(ctx, services))
    .post(
      "/api/articles",
      { body: articlesRequest },
      async ({ body, request, user }) => {
        if (
          !body.sources.length &&
          body.view !== "today" &&
          !body.query &&
          body.folder === undefined
        )
          return json(articlesResponse, []);
        const articles = await articlesDataService.getUserArticlesForSources(
          body.sources,
          user.id,
          body.cursor,
          body.filter,
          body.view === "today"
            ? { allSubscribed: true, publishedWithinHours: todayWindowHours }
            : body.query
              ? { allSubscribed: true, query: body.query }
              : body.folder === undefined
                ? {}
                : { folderId: body.folder },
        );
        return json(
          articlesResponse,
          articles.map(({ revision, ...article }) =>
            Object.assign(article, body.revision ? { revision } : {}, {
              url: safeArticleUrl(article.url, request.url),
            }),
          ),
        );
      },
    )
    .delete(
      "/api/articles",
      { body: removeArticlesRequest },
      async ({ body, request, user }) => {
        const removed = await articlesDataService.removeUserArticles(
          body.removedArticleIdList,
          user.id,
        );
        console.info(
          JSON.stringify({
            cfRay: request.headers.get("cf-ray"),
            event: "articles.delete",
            removed: removed.articleIds,
            replayQueuedAt: request.headers.get(replayHeader),
            requested: body.removedArticleIdList,
            trace:
              request.headers
                .get(deleteTraceHeader)
                ?.slice(0, MAX_TRACE_LOG_LENGTH) ?? null,
            userAgent: request.headers.get("user-agent"),
            userId: user.id,
          }),
        );
        return withUnreadCounts(removed, user.id);
      },
    )
    .patch(
      "/api/articles",
      { body: readArticlesRequest },
      async ({ body, user }) =>
        withUnreadCounts(
          await articlesDataService.setUserArticlesRead(
            body.articleIdList,
            user.id,
            body.read,
          ),
          user.id,
        ),
    )
    .get("/api/folders", async ({ user }) =>
      json(foldersResponse, await foldersDataService.getUserFolders(user.id)),
    )
    .post(
      "/api/folders",
      { body: createFolderRequest },
      async ({ body, user }) =>
        json(
          folderResponse,
          await foldersDataService.createFolder(user.id, body.name),
        ),
    )
    .delete(
      "/api/folders",
      { body: removeFolderRequest },
      async ({ body, user }) => {
        const result = await foldersDataService.removeEmptyUserFolder(
          user.id,
          body.removeFolderId,
        );
        if (result === "not-found") return jsonError("Folder not found", 404);
        if (result === "not-empty")
          return jsonError("Folder is not empty", 409);
        return json(removedIdResponse, body.removeFolderId);
      },
    )
    .patch(
      "/api/folders",
      { body: updateFolderRequest },
      async ({ body, user }) => {
        const updated = await foldersDataService.renameFolder(
          user.id,
          body.folderId,
          body.folderName,
        );
        if (!updated) return jsonError("Folder not found", 404);
        return json(updatedFolderResponse, { folderId: updated.id });
      },
    )
    .delete(
      "/api/source",
      { body: removeSourceRequest },
      async ({ body, user }) => {
        await userSourcesDataService.removeSourceFromUser(
          user.id,
          body.removeSourceId,
        );
        return json(removedIdResponse, body.removeSourceId);
      },
    )
    .patch(
      "/api/source",
      { body: updateSourceRequest },
      async ({ body, user }) => {
        const updated = await userSourcesDataService.updateUserSource(
          user.id,
          body.sourceId,
          { name: body.sourceName, parentId: body.sourceFolder },
        );
        if (!updated) return jsonError("Invalid folder or source", 400);
        return json(updatedSourceResponse, { sourceId: updated.id });
      },
    )
    .patch(
      "/api/source/snooze",
      { body: snoozeSourceRequest },
      async ({ body, user }) => {
        const updated = await userSourcesDataService.setSourceSnooze(
          user.id,
          body.sourceId,
          body.pausedUntil === null ? null : new Date(body.pausedUntil),
        );
        if (!updated) return jsonError("Invalid source", 400);
        return json(snoozedSourceResponse, {
          pausedUntil: updated.pausedUntil,
          sourceId: updated.id,
        });
      },
    )
    .get(
      "/api/article",
      { query: articleQuery },
      async ({ query, request, user }) => {
        const article = await articlesDataService.getUserArticle(
          query.article,
          user.id,
        );
        if (!article) return jsonError("Article not found", 404);
        const { sanitizedVersion, ...rest } = article;
        return json(articleResponse, {
          ...rest,
          content:
            sanitizedVersion === sanitizerVersion
              ? article.content
              : await feedRequests.sanitize(article.content),
          url: safeArticleUrl(article.url, request.url),
        });
      },
    );
};
