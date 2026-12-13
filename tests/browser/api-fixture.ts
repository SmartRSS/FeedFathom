import {
  expect,
  type BrowserContext,
  type Page,
  type Route,
} from "@playwright/test";
import { type } from "arktype";
import {
  articlesRequest,
  createFolderRequest,
  loginRequest,
  newsletterAddressRequest,
  readArticlesRequest,
  removeArticlesRequest,
  removeFolderRequest,
  removeSourceRequest,
  subscribeRequest,
  updateFolderRequest,
  updateSourceRequest,
} from "#shared/contracts/requests.ts";
import {
  adminSourcesResponse,
  articleResponse,
  articlesResponse,
  errorResponse,
  folderResponse,
  foldersResponse,
  foundFeedsResponse,
  previewResponse,
  registrationResponse,
  removedArticlesResponse,
  removedIdResponse,
  sessionResponse,
  sessionsResponse,
  subscriptionResponse,
  successResponse,
  treeResponse,
  updatedFolderResponse,
  updatedSourceResponse,
  webSubProbeResponse,
  type Article,
  type ArticleSummary,
  type TreeNode,
} from "#shared/contracts/responses.ts";
import { invalidRequestMessage } from "#platform/http/json.ts";
import {
  accountHeader,
  accountMismatchStatus,
} from "#shared/contracts/headers.ts";

export function respond<S extends type.Any>(
  route: Route,
  schema: S,
  body: S["inferIn"],
  status = 200,
) {
  const out: S["infer"] | type.errors = schema(body);
  if (out instanceof type.errors) {
    throw new Error(
      `Fixture answer to ${route.request().url()} breaks its contract: ${out.summary}`,
    );
  }
  return route.fulfill({ json: body, status });
}

export const refuse = (route: Route, status: number, error: string) =>
  respond(route, errorResponse, { error }, status);

export const malformed = (route: Route, body: unknown) =>
  route.fulfill({ json: body });

type SessionUser = NonNullable<(typeof sessionResponse.infer)["user"]>;
type SessionEntry = (typeof sessionsResponse.infer)["sessions"][number];

const user = {
  email: "reader@example.com",
  id: 42,
  isAdmin: false,
  name: "Reader",
  status: "active",
} satisfies SessionUser;

const source = {
  favicon: null,
  homeUrl: "https://news.example/",
  kind: "feed",
  name: "Tech News",
  type: "source",
  uid: "3",
  unreadCount: 2,
  xmlUrl: "https://news.example/feed.xml",
} satisfies TreeNode;

const subscribedSource = {
  favicon: null,
  homeUrl: "https://preview.example/",
  kind: "feed",
  name: "Tech Preview",
  type: "source",
  uid: "9",
  unreadCount: 1,
  xmlUrl: "https://preview.example/feed.xml",
} satisfies TreeNode;

const article = {
  author: "News Author",
  content: "<p>Feed article content</p>",
  guid: "article-11",
  id: 11,
  lastSeenInFeedAt: "2026-07-20T12:00:00.000Z",
  publishedAt: "2026-07-20T11:00:00.000Z",
  sourceId: 3,
  title: "First article",
  updatedAt: null,
  url: "https://articles.example/first",
} satisfies Article;

const secondArticle = {
  ...article,
  guid: "article-12",
  id: 12,
  title: "Second article",
  url: "https://articles.example/second",
};
const thirdArticle = {
  ...article,
  guid: "article-13",
  id: 13,
  title: "Third article",
  url: "https://articles.example/third",
};

const longContent = Array.from(
  { length: 300 },
  (_, index) => `<p>Paragraph ${index} of a very long article.</p>`,
).join("");

const manyArticles = Array.from({ length: 60 }, (_, index) => ({
  ...article,
  guid: `article-${100 + index}`,
  id: 100 + index,
  title: `Article ${100 + index}`,
  url: `https://articles.example/${100 + index}`,
}));

const subscribedArticle = {
  author: "Preview Author",
  content: "<p>Subscribed feed content</p>",
  guid: "article-19",
  id: 19,
  lastSeenInFeedAt: "2026-07-21T12:00:00.000Z",
  publishedAt: "2026-07-21T11:00:00.000Z",
  sourceId: 9,
  title: "Subscribed article",
  updatedAt: null,
  url: "https://articles.example/subscribed",
} satisfies Article;

const newsletterArticle = {
  author: "editor@letters.example",
  content: "<p>Confirm your subscription</p>",
  guid: "article-21",
  id: 21,
  lastSeenInFeedAt: "2026-07-22T12:00:00.000Z",
  publishedAt: "2026-07-22T11:00:00.000Z",
  sourceId: 21,
  title: "Confirm your subscription",
  updatedAt: null,
  url: "",
} satisfies Article;

const summary = (item: Article, read = false): ArticleSummary => ({
  author: item.author,
  id: item.id,
  publishedAt: item.publishedAt,
  read,
  sourceId: item.sourceId,
  title: item.title,
  url: item.url,
});

type ApiFixtureState = {
  account: number;
  articleRequests: number;
  authenticated: boolean;
  deliverNewsletter: (to: string) => boolean;
  failReservations: boolean;
  newsletterDelivered: boolean;
  newsletterSubscription: string | undefined;
  reservedAddresses: string[];
  readMarks: number[][];
  readArticleIds: Set<number>;
  findRequests: number;
  releaseSlowPreview: () => void;
  removedArticleIds: number[];
  removedFolderIds: number[];
  removedSourceIds: number[];
  revokedSessionIds: number[];
  revokedOtherSessions: boolean;
  subscribed: boolean;
  subscriptionBodies: object[];
  treeRequests: number;
  updatedFolder: { name: string } | undefined;
  updatedSource: { name: string; parentId: null | number } | undefined;
  webSubProbes: string[];
};

export async function installApiFixture(
  page: BrowserContext | Page,
  options: {
    admin?: boolean;
    authenticated?: boolean;
    discoveryRace?: boolean;
    emptyFolder?: boolean;
    notAdmin?: boolean;
    failing?: { daysSinceSuccess: number; reason: string };
    folderCreateFailure?: boolean;
    foldersFailure?: boolean;
    holdWebSubProbes?: boolean;
    longArticle?: boolean;
    mailDomain?: string;
    manyArticles?: boolean;
    multipleArticles?: boolean;
    passwordResetEnabled?: boolean;
    previewTruncated?: boolean;
    sessionFailure?: boolean;
    treeFailure?: boolean;
    websubFeed?: boolean;
  } = {},
): Promise<ApiFixtureState> {
  const slowPreview = Promise.withResolvers<void>();
  const state: ApiFixtureState = {
    account: user.id,
    articleRequests: 0,
    authenticated: options.authenticated ?? true,
    deliverNewsletter: (to) => {
      state.newsletterDelivered = state.reservedAddresses.includes(to);
      return state.newsletterDelivered;
    },
    failReservations: false,
    findRequests: 0,
    newsletterDelivered: false,
    newsletterSubscription: undefined,
    readArticleIds: new Set<number>(),
    readMarks: [],
    releaseSlowPreview: () => slowPreview.resolve(),
    removedArticleIds: [],
    removedFolderIds: [],
    removedSourceIds: [],
    reservedAddresses: [],
    revokedOtherSessions: false,
    revokedSessionIds: [],
    subscribed: false,
    subscriptionBodies: [],
    treeRequests: 0,
    updatedFolder: undefined,
    updatedSource: undefined,
    webSubProbes: [],
  };

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const named = request.headers()[accountHeader.toLowerCase()];

    if (
      state.authenticated &&
      named !== undefined &&
      named !== String(state.account)
    )
      return refuse(
        route,
        accountMismatchStatus,
        "Signed in to another account",
      );

    if (method === "GET" && url.pathname === "/api/session") {
      if (options.sessionFailure)
        return malformed(route, { user: { id: "malformed" } });
      return respond(route, sessionResponse, {
        ...(options.mailDomain ? { mailDomain: options.mailDomain } : {}),
        user: state.authenticated
          ? { ...user, id: state.account, isAdmin: options.admin ?? false }
          : null,
      });
    }

    if (method === "GET" && url.pathname === "/api/register") {
      return respond(route, registrationResponse, {
        passwordResetEnabled: options.passwordResetEnabled ?? false,
        registrationStatus: "DISABLED",
        turnstileSiteKey: null,
      });
    }

    if (method === "POST" && url.pathname === "/api/login") {
      expect(loginRequest.in.assert(request.postDataJSON())).toEqual({
        email: "reader@example.com",
        password: "password",
      });
      state.authenticated = true;
      return respond(route, successResponse, { success: true });
    }

    if (method === "POST" && url.pathname === "/api/logout") {
      state.authenticated = false;
      return respond(route, successResponse, { success: true });
    }

    if (method === "GET" && url.pathname === "/api/options/sessions") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const sessions: SessionEntry[] = [
        {
          createdAt: "2026-09-08T00:00:00.000Z",
          current: true,
          expiresAt: "2027-09-08T00:00:00.000Z",
          id: 1,
          lastUsedAt: "2026-09-08T12:00:00.000Z",
          userAgent: "This browser",
        },
        {
          createdAt: "2026-09-01T00:00:00.000Z",
          current: false,
          expiresAt: "2027-09-01T00:00:00.000Z",
          id: 2,
          lastUsedAt: "2026-09-01T12:00:00.000Z",
          userAgent: "Phone",
        },
      ].filter(
        (session) =>
          !state.revokedSessionIds.includes(session.id) &&
          !(state.revokedOtherSessions && !session.current),
      );
      return respond(route, sessionsResponse, { sessions });
    }

    if (method === "POST" && url.pathname === "/api/options/password") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      state.revokedOtherSessions = true;
      return respond(route, successResponse, { success: true });
    }

    if (method === "DELETE" && url.pathname === "/api/options/sessions") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      state.revokedOtherSessions = true;
      return respond(route, successResponse, { success: true });
    }

    if (
      method === "DELETE" &&
      url.pathname.startsWith("/api/options/sessions/")
    ) {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const id = Number(url.pathname.slice("/api/options/sessions/".length));
      if (id === 1)
        return refuse(
          route,
          400,
          "The current session signs out via Logout instead.",
        );
      state.revokedSessionIds.push(id);
      return respond(route, successResponse, { success: true });
    }

    if (method === "GET" && url.pathname === "/api/events") {
      return route.fulfill({ status: 204 });
    }

    if (method === "GET" && url.pathname === "/api/tree") {
      state.treeRequests++;
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      if (options.treeFailure) return malformed(route, { tree: "malformed" });
      const currentSource = {
        ...source,
        ...(state.updatedSource ? { name: state.updatedSource.name } : {}),
        ...(options.failing
          ? {
              failing: {
                lastSuccess: new Date(
                  Date.now() - options.failing.daysSinceSuccess * 86_400_000,
                ).toJSON(),
                reason: options.failing.reason,
              },
            }
          : {}),
      };
      const reading: TreeNode[] = [];
      if (!state.removedSourceIds.includes(3)) reading.push(currentSource);
      if (state.subscribed && !state.removedSourceIds.includes(9))
        reading.push(subscribedSource);
      if (state.newsletterSubscription)
        reading.push({
          favicon: null,
          homeUrl: "http://127.0.0.1",
          kind: "email",
          name: "Letters",
          type: "source",
          uid: "21",
          unreadCount: state.newsletterDelivered ? 1 : 0,
          xmlUrl: state.newsletterSubscription,
        });
      const tree: TreeNode[] = [];
      if (!state.removedFolderIds.includes(7)) {
        tree.push({
          children: reading,
          name: state.updatedFolder?.name ?? "Reading",
          type: "folder",
          uid: "7",
        });
        if (options.emptyFolder)
          tree.push({ children: [], name: "Later", type: "folder", uid: "12" });
      }
      return respond(route, treeResponse, { tree });
    }

    if (method === "POST" && url.pathname === "/api/articles") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      state.articleRequests += 1;
      const {
        filter = "unread",
        query,
        sources,
      } = articlesRequest.in.assert(request.postDataJSON());
      if (query) {
        const terms = query.toLowerCase();
        return respond(
          route,
          articlesResponse,
          [article, secondArticle, thirdArticle, subscribedArticle]
            .filter((item) => item.title.toLowerCase().includes(terms))
            .map((item) => summary(item, state.readArticleIds.has(item.id))),
        );
      }
      expect(sources.every((sourceId) => [3, 9, 21].includes(sourceId))).toBe(
        true,
      );
      if (sources.length === 1 && sources[0] === 21) {
        return respond(
          route,
          articlesResponse,
          state.newsletterDelivered ? [summary(newsletterArticle)] : [],
        );
      }
      if (sources.length === 1 && sources[0] === 9) {
        return respond(route, articlesResponse, [summary(subscribedArticle)]);
      }
      const techNewsArticles = options.manyArticles
        ? manyArticles
        : options.multipleArticles
          ? [article, secondArticle, thirdArticle]
          : options.longArticle
            ? [{ ...article, content: longContent }]
            : [article];
      return respond(
        route,
        articlesResponse,
        techNewsArticles
          .filter((item) => !state.removedArticleIds.includes(item.id))
          .filter((item) => {
            if (filter === "all") return true;
            const read = state.readArticleIds.has(item.id);
            return filter === "read" ? read : !read;
          })
          .map((item) => summary(item, state.readArticleIds.has(item.id))),
      );
    }

    if (method === "PATCH" && url.pathname === "/api/articles") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const { articleIdList, read } = readArticlesRequest.in.assert(
        request.postDataJSON(),
      );
      state.readMarks.push(articleIdList);
      for (const id of articleIdList) {
        if (read) state.readArticleIds.add(id);
        else state.readArticleIds.delete(id);
      }
      return respond(route, removedArticlesResponse, articleIdList);
    }

    if (method === "DELETE" && url.pathname === "/api/articles") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const { removedArticleIdList } = removeArticlesRequest.in.assert(
        request.postDataJSON(),
      );
      state.removedArticleIds.push(...removedArticleIdList);
      return respond(route, removedArticlesResponse, removedArticleIdList);
    }

    if (method === "GET" && url.pathname === "/api/article") {
      const id = url.searchParams.get("article");
      const numeric = Number(id);
      const fromMany =
        options.manyArticles === true &&
        Number.isInteger(numeric) &&
        numeric >= 100 &&
        numeric < 100 + manyArticles.length;
      if (fromMany) {
        const item = manyArticles[numeric - 100]!;
        return respond(route, articleResponse, {
          ...item,
          content: longContent,
        });
      }
      expect(["11", "12", "13", "19", "21"]).toContain(id);
      if (id === "19")
        return respond(route, articleResponse, subscribedArticle);
      if (id === "21")
        return respond(route, articleResponse, newsletterArticle);
      if (id === "12") return respond(route, articleResponse, secondArticle);
      if (id === "13") return respond(route, articleResponse, thirdArticle);
      return respond(
        route,
        articleResponse,
        options.longArticle ? { ...article, content: longContent } : article,
      );
    }

    if (method === "POST" && url.pathname === "/api/folders") {
      expect(createFolderRequest.in.assert(request.postDataJSON())).toEqual({
        name: "Saved",
      });
      if (options.folderCreateFailure)
        return malformed(route, { id: "malformed" });
      return respond(route, folderResponse, {
        createdAt: "2026-07-01T00:00:00.000Z",
        id: 8,
        name: "Saved",
        updatedAt: "2026-07-01T00:00:00.000Z",
        userId: 42,
      });
    }

    if (method === "DELETE" && url.pathname === "/api/source") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const { removeSourceId } = removeSourceRequest.in.assert(
        request.postDataJSON(),
      );
      state.removedSourceIds.push(removeSourceId);
      return respond(route, removedIdResponse, removeSourceId);
    }

    if (method === "PATCH" && url.pathname === "/api/source") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const { sourceFolder, sourceId, sourceName } =
        updateSourceRequest.in.assert(request.postDataJSON());
      expect(sourceId).toBe(3);
      state.updatedSource = { name: sourceName, parentId: sourceFolder };
      return respond(route, updatedSourceResponse, { sourceId });
    }

    if (method === "PATCH" && url.pathname === "/api/folders") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const { folderId, folderName } = updateFolderRequest.in.assert(
        request.postDataJSON(),
      );
      expect(folderId).toBe(7);
      state.updatedFolder = { name: folderName };
      return respond(route, updatedFolderResponse, { folderId });
    }

    if (method === "DELETE" && url.pathname === "/api/folders") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      const { removeFolderId } = removeFolderRequest.in.assert(
        request.postDataJSON(),
      );
      state.removedFolderIds.push(removeFolderId);
      return respond(route, removedIdResponse, removeFolderId);
    }

    if (method === "GET" && url.pathname === "/api/folders") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      if (options.foldersFailure)
        return malformed(route, { folders: "malformed" });
      return respond(route, foldersResponse, [
        {
          createdAt: "2026-07-01T00:00:00.000Z",
          id: 7,
          name: "Reading",
          updatedAt: "2026-07-01T00:00:00.000Z",
          userId: 42,
        },
        ...(options.emptyFolder
          ? [
              {
                createdAt: "2026-07-01T00:00:00.000Z",
                id: 12,
                name: "Later",
                updatedAt: "2026-07-01T00:00:00.000Z",
                userId: 42,
              },
            ]
          : []),
      ]);
    }

    if (method === "GET" && url.pathname === "/api/find") {
      state.findRequests++;
      expect(url.searchParams.get("link")).toBe("https://preview.example/");
      return respond(
        route,
        foundFeedsResponse,
        options.discoveryRace
          ? [
              {
                title: "Slow feed",
                url: "https://preview.example/slow.xml",
                websub: false,
              },
              {
                title: "Fast feed",
                url: "https://preview.example/fast.xml",
                websub: false,
              },
            ]
          : [
              {
                title: "Tech Preview",
                url: "https://preview.example/feed.xml",
                websub: false,
              },
              ...(options.websubFeed
                ? [
                    {
                      title: "Tech Comments",
                      url: "https://preview.example/comments.xml",
                      websub: false,
                    },
                  ]
                : []),
            ],
      );
    }

    if (method === "GET" && url.pathname === "/api/websub") {
      const feedUrl = url.searchParams.get("feedUrl") ?? "";
      state.webSubProbes.push(feedUrl);
      if (options.holdWebSubProbes) return;
      return respond(route, webSubProbeResponse, {
        websub: Boolean(options.websubFeed) && feedUrl.endsWith("/feed.xml"),
      });
    }

    if (method === "GET" && url.pathname === "/api/preview") {
      const feedUrl = url.searchParams.get("feedUrl") ?? "";
      if (options.discoveryRace && feedUrl.endsWith("/slow.xml"))
        await slowPreview.promise;
      else if (!options.discoveryRace)
        expect(feedUrl).toBe("https://preview.example/feed.xml");
      const title = options.discoveryRace
        ? feedUrl.endsWith("/fast.xml")
          ? "Fast feed"
          : "Slow feed"
        : "Tech Preview";
      return respond(route, previewResponse, {
        articles: [
          {
            author: "Preview Author",
            content: "<p>Preview article content</p>",
            publishedAt: "2026-07-21T11:00:00.000Z",
            title: `${title} article`,
            url: "https://articles.example/preview",
          },
        ],
        description: "Preview description",
        feedUrl,
        link: "https://preview.example/",
        title,
        truncated: options.previewTruncated ?? false,
      });
    }

    if (method === "POST" && url.pathname === "/api/newsletter-address") {
      if (state.failReservations)
        return refuse(route, 500, "Internal server error");
      const { address } = newsletterAddressRequest.in.assert(
        request.postDataJSON(),
      );
      state.reservedAddresses.push(address);
      return respond(route, successResponse, { success: true });
    }

    if (method === "POST" && url.pathname === "/api/subscribe") {
      const body = subscribeRequest.in.assert(request.postDataJSON());
      if (state.reservedAddresses.includes(body.sourceUrl)) {
        state.subscriptionBodies.push(body);
        state.newsletterSubscription = body.sourceUrl;
        return respond(route, subscriptionResponse, { sourceId: 21 });
      }
      if (body.sourceUrl.endsWith("@mail.example"))
        return refuse(route, 422, invalidRequestMessage);
      expect(body).toEqual({
        sourceFolder: 7,
        sourceName: "Tech Preview",
        sourceUrl: "https://preview.example/feed.xml",
      });
      state.subscriptionBodies.push(body);
      state.subscribed = true;
      return respond(route, subscriptionResponse, { sourceId: 9 });
    }

    if (url.pathname === "/api/admin") {
      if (!state.authenticated) return refuse(route, 401, "Unauthorized");
      if (options.notAdmin) return refuse(route, 403, "Unauthorized");
      if (method === "GET")
        return respond(route, adminSourcesResponse, [
          {
            createdAt: "2026-07-01T00:00:00.000Z",
            homeUrl: source.homeUrl,
            id: 3,
            lastAttempt: null,
            lastFetchTrigger: null,
            lastSuccess: null,
            recentFailureDetails: "",
            recentFailures: 0,
            subscriberCount: 1,
            url: source.xmlUrl,
            websubStatus: "none",
          },
        ]);
      if (method === "POST")
        return respond(route, successResponse, { success: true });
      if (method === "DELETE") {
        const { removeSourceId } = removeSourceRequest.in.assert(
          request.postDataJSON(),
        );
        return respond(route, removedIdResponse, removeSourceId);
      }
    }

    throw new Error(
      `Unexpected browser request: ${method} ${url.pathname}${url.search}`,
    );
  });

  return state;
}
