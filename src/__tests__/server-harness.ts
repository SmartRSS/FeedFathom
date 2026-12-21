import { loadConfig } from "#platform/config.ts";
import type { RedirectMap } from "#features/feeds/redirect-map.ts";
import type { ArticlesDataService } from "#features/feeds/article-data-service.ts";
import { type EmailHandler } from "#features/mail-ingest/email-handler.ts";
import type { FeedParser } from "#features/feeds/feed-parser.ts";
import type { FeedPreviewCache } from "#features/feeds/feed-preview-cache.ts";
import type { FoldersDataService } from "#features/feeds/folder-data-service.ts";
import type { MailSender } from "#features/auth/mail-sender.ts";
import type { OpmlImportService } from "#features/feeds/opml-import-service.ts";
import type { OutboundFetchBudget } from "#features/feeds/outbound-fetch-budget.ts";
import type { SourceEnqueuer } from "#features/feeds/source-enqueue.ts";
import type { SourcesDataService } from "#features/feeds/source-data-service.ts";
import type { UserSourcesDataService } from "#features/feeds/user-source-data-service.ts";
import type { UsersDataService } from "#features/auth/user-data-service.ts";
import type { WebSubStateService } from "#features/feeds/websub-state-service.ts";
import type { ArticleEventHub } from "#features/reader/article-event-hub.ts";
import { ArticleImporter } from "#features/feeds/article-import.ts";
import { resolve } from "node:path";
import { strictFake } from "#shared/__tests__/strict-fake.ts";
import type { AuthThrottle } from "#features/auth/auth-throttle.ts";
import {
  loopbackWorkerJobs,
  loopbackWorkerRequests,
} from "#platform/__tests__/loopback-worker-requests.ts";
import {
  createFeedRequestHandlers,
  type FeedRequestHandlerServices,
  FeedRequests,
} from "#features/feeds/feed-requests.ts";
import {
  createSourceJobHandlers,
  type SourceJobHandlerServices,
  SourceJobs,
} from "#features/feeds/source-jobs.ts";
import {
  createMailRequestHandlers,
  MailRequests,
} from "#features/mail-ingest/mail-requests.ts";
import { createServerApp, type ServerServices } from "../server-app.ts";

const spaDirectory = resolve(import.meta.dir, "../spa");

export const runLease: UserSourcesDataService["withSubscriptionInitializationLease"] =
  async (_subscriptionId, work) => ({
    outcome: "claimed",
    result: await work(),
  });

export const sessionUser = {
  email: "reader@example.com",
  id: 42,
  isAdmin: false,
  name: "Reader",
  status: "active" as const,
};

export const account = {
  activationToken: null,
  activationTokenExpiresAt: null,
  createdAt: new Date("2026-07-20T12:00:00.000Z"),
  email: sessionUser.email,
  id: sessionUser.id,
  isAdmin: false,
  lastSeenAt: new Date("2026-07-20T12:00:00.000Z"),
  name: sessionUser.name,
  password: "hashed-password",
  passwordResetTokenExpiresAt: null,
  passwordResetTokenHash: null,
  status: "active" as const,
  updatedAt: new Date("2026-07-20T12:00:00.000Z"),
};

type WorkerDependencies = {
  articleImporter: ArticleImporter;
  emailHandler: EmailHandler;
  feedParser: FeedParser;
  feedPreviewCache: FeedPreviewCache;
  httpClient: FeedRequestHandlerServices["httpClient"] &
    SourceJobHandlerServices["httpClient"];
  redirectMap: SourceJobHandlerServices["redirectMap"];
  sourceEnqueuer: SourceJobHandlerServices["sourceEnqueuer"];
};

export type Dependencies = {
  -readonly [Key in keyof ServerServices]: ServerServices[Key];
} & { worker: WorkerDependencies };

const loopbackRequests = (current: () => WorkerDependencies) => {
  const workerRequests = loopbackWorkerRequests(() => {
    const worker = current();
    return new Map([
      ...createFeedRequestHandlers(worker),
      ...createMailRequestHandlers(worker.emailHandler),
    ]);
  });
  const workerJobs = loopbackWorkerJobs(
    () => new Map(createSourceJobHandlers(current())),
  );
  return {
    feedRequests: new FeedRequests(workerRequests),
    mailRequests: new MailRequests(workerRequests),
    sourceJobs: new SourceJobs(workerJobs),
  };
};

export function createDependencies(): Dependencies {
  const config = loadConfig({
    DATABASE_URL: "postgres://feedfathom:feedfathom@localhost/feedfathom",
  });
  const articlesDataService = strictFake<ArticlesDataService>(
    {
      async getUserArticle() {
        return undefined;
      },
      async getUserArticlesForSources() {
        return [];
      },
    },
    "articlesDataService",
  );
  const sourcesDataService = strictFake<SourcesDataService>(
    {
      async deleteSource() {},
      async getFavicon() {
        return null;
      },
      async listAllSources() {
        return [];
      },
      async successSource() {},
      async updateSourceUrl() {
        return "updated";
      },
    },
    "sourcesDataService",
  );
  const userSourcesDataService = strictFake<UserSourcesDataService>(
    {
      async getUserSourceIds() {
        return [];
      },
      async getUserSources() {
        return [];
      },
    },
    "userSourcesDataService",
  );
  const usersDataService: UsersDataService = strictFake<UsersDataService>(
    {
      async activate() {
        return false;
      },
      async authenticate() {
        return undefined;
      },
      async createSession() {
        return "test-session";
      },
      async deleteOtherSessions() {},
      async deleteSession() {},
      async deleteSessionById() {},
      async findUser() {
        return undefined;
      },
      async findUserByPasswordResetToken() {
        return undefined;
      },
      async getUserCount() {
        return 0;
      },
      async listSessions() {
        return [];
      },
    },
    "usersDataService",
  );
  const dependencies: Omit<
    Dependencies,
    "feedRequests" | "mailRequests" | "sourceJobs"
  > = {
    articleEventHub: strictFake<ArticleEventHub>(
      { close: () => {} },
      "articleEventHub",
    ),
    articlesDataService,
    authThrottle: strictFake<AuthThrottle>(
      {
        async attempt() {
          return true;
        },
        async attemptPasswordChange() {
          return true;
        },
        async passwordChanged() {},
        async succeeded() {},
      },
      "authThrottle",
    ),
    config,
    fetcher: async () => Response.json({ success: false }),
    foldersDataService: strictFake<FoldersDataService>(
      {
        async getUserFolders() {
          return [];
        },
      },
      "foldersDataService",
    ),
    mailSender: strictFake<MailSender>(
      {
        async sendAccountExistsEmail() {},
        async sendActivationEmail() {},
        async sendPasswordResetEmail() {},
      },
      "mailSender",
    ),
    opmlImportService: strictFake<OpmlImportService>({}, "opmlImportService"),
    outboundFetchBudget: strictFake<OutboundFetchBudget>(
      { async consume() {} },
      "outboundFetchBudget",
    ),
    password: {
      async hash(value) {
        return `hashed:${value}`;
      },
      async verify(value, hash) {
        return hash === `hashed:${value}`;
      },
    },
    redirectMap: strictFake<RedirectMap>(
      {
        async getAllRedirects() {
          return {};
        },
        async removeRedirect() {},
      },
      "redirectMap",
    ),
    sourcesDataService,
    userSourcesDataService,
    usersDataService,
    websubStateService: strictFake<WebSubStateService>(
      {
        async findSourceByWebSubCallbackToken() {
          return undefined;
        },
      },
      "websubStateService",
    ),
    worker: {
      articleImporter: new ArticleImporter(
        articlesDataService,
        userSourcesDataService,
        { publish() {} },
        sourcesDataService,
      ),
      emailHandler: strictFake<EmailHandler>({}, "emailHandler"),
      feedParser: strictFake<FeedParser>(
        {
          async preview() {
            return { failure: "" };
          },
        },
        "feedParser",
      ),
      feedPreviewCache: strictFake<FeedPreviewCache>(
        {
          async get() {
            return undefined;
          },
          async save() {},
        },
        "feedPreviewCache",
      ),
      httpClient: strictFake<WorkerDependencies["httpClient"]>(
        { async seedCache() {} },
        "workerHttpClient",
      ),
      redirectMap: { resolveUrl: async (url) => url },
      sourceEnqueuer: strictFake<SourceEnqueuer>(
        { async enqueueSource() {}, async enqueueWebSubDiscovery() {} },
        "sourceEnqueuer",
      ),
    },
  };
  const withRequests: Dependencies = {
    ...dependencies,
    ...loopbackRequests(() => withRequests.worker),
  };
  return withRequests;
}

export const appFor = async (
  dependencies: Dependencies,
  production = false,
) => {
  dependencies.config.production = production;
  return await createServerApp(dependencies, { spaDirectory });
};

export type App = Awaited<ReturnType<typeof appFor>>;

export type RequestOptions = {
  auth?: boolean;
  headers?: Record<string, string>;
  origin?: string;
};

export const send = (
  app: App,
  method: string,
  path: string,
  body?: unknown,
  {
    auth = false,
    headers = {},
    origin = "http://localhost",
  }: RequestOptions = {},
) =>
  app.handle(
    new Request(`${origin}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        ...(auth ? { cookie: "sid=test" } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
    }),
  );

export const get = (app: App, path: string, options?: RequestOptions) =>
  send(app, "GET", path, undefined, options);

export const post = (
  app: App,
  path: string,
  body?: unknown,
  options?: RequestOptions,
) => send(app, "POST", path, body, options);

export const authenticated = (dependencies: Dependencies) => {
  dependencies.usersDataService.authenticate = async () => sessionUser;
};
