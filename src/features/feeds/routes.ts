import type * as feeds from "#features/feeds/services.ts";
import type { AppConfig } from "#platform/config.ts";
import { type } from "arktype";
import { Elysia } from "elysia";
import {
  findQuery,
  newsletterAddressRequest,
  opmlUploadField,
  previewQuery,
  refreshSourceRequest,
  subscribeRequest,
  websubVerificationQuery,
} from "#shared/contracts/requests.ts";
import {
  errorResponse,
  foundFeedsResponse,
  previewResponse,
  subscriptionResponse,
  successResponse,
  webSubProbeResponse,
} from "#shared/contracts/responses.ts";
import { classifyFetchFailure } from "#shared/util/fetch-failure.ts";
import {
  isMintedNewsletterAddress,
  isNewsletterAddress,
} from "#shared/util/newsletter-address.ts";
import { maximumFeedBodyBytes } from "#platform/http/http-cache-store.ts";
import { invalidRequestMessage, json, jsonError } from "#platform/http/json.ts";
import {
  type AuthedUser,
  createAuthPlugin,
} from "#features/auth/session-plugin.ts";
import { buildOpml, subscriptionTree } from "#features/feeds/opml-export.ts";
import {
  resolveLeaseSeconds,
  verifyHubSignature,
  webSubCallbackPath,
} from "#features/feeds/websub.ts";

export type FeedRouteServices = Parameters<typeof createAuthPlugin>[0] &
  Pick<
    typeof feeds,
    | "feedRequests"
    | "foldersDataService"
    | "opmlImportService"
    | "outboundFetchBudget"
    | "sourceJobs"
    | "sourcesDataService"
    | "userSourcesDataService"
    | "websubStateService"
  > & { config: AppConfig };

const maximumOpmlBytes = 1024 * 1024;

const newsletterHomeUrl = (
  config: Pick<AppConfig, "publicOrigin">,
  request: Request,
) => config.publicOrigin?.origin ?? new URL(request.url).origin;

function parseFaviconDataUrl(dataUrl: string) {
  const comma = dataUrl.indexOf(",");
  if (comma < 13 || comma + 1 >= dataUrl.length) return undefined;
  const header = dataUrl.slice(0, comma).toLowerCase();
  if (!header.startsWith("data:image/") || !header.endsWith(";base64")) {
    return undefined;
  }
  const meta = dataUrl.slice(5, comma - 7);
  const semi = meta.indexOf(";");
  const contentType = (semi === -1 ? meta : meta.slice(0, semi)).trim();
  if (contentType.length <= 6) return undefined;
  return {
    body: Buffer.from(dataUrl.slice(comma + 1), "base64"),
    contentType,
  };
}

export async function getFaviconHandler(
  {
    params,
    status,
  }: { params: { id: string }; status: (code: number) => unknown },
  { sourcesDataService }: Pick<typeof feeds, "sourcesDataService">,
) {
  const sourceId = Number(params.id);
  const dataUrl = Number.isInteger(sourceId)
    ? await sourcesDataService.getFavicon(sourceId)
    : null;
  const parsed = dataUrl ? parseFaviconDataUrl(dataUrl) : undefined;
  if (!parsed) return status(404);
  return new Response(parsed.body, {
    headers: {
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Content-Type": parsed.contentType,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function postRefreshSourceHandler(
  {
    body,
    user,
  }: {
    body: typeof refreshSourceRequest.infer;
    user: Pick<AuthedUser, "id">;
  },
  {
    outboundFetchBudget,
    sourceJobs,
    userSourcesDataService,
  }: Pick<
    FeedRouteServices,
    "outboundFetchBudget" | "sourceJobs" | "userSourcesDataService"
  >,
) {
  await outboundFetchBudget.consume(user.id);
  if (!(await userSourcesDataService.isSubscribed(user.id, body.sourceId)))
    return jsonError("Invalid source", 400);
  await sourceJobs.refresh([body.sourceId]);
  return json(successResponse, { success: true });
}

export async function postNewsletterAddressHandler(
  {
    body,
    request,
    user,
  }: {
    body: typeof newsletterAddressRequest.infer;
    request: Request;
    user: Pick<AuthedUser, "id">;
  },
  {
    config,
    outboundFetchBudget,
    sourcesDataService,
  }: Pick<
    FeedRouteServices,
    "config" | "outboundFetchBudget" | "sourcesDataService"
  >,
) {
  await outboundFetchBudget.consume(user.id);
  const domain = config.mailDomain;
  if (!domain) return jsonError("Email subscriptions are not allowed.", 400);
  if (!isNewsletterAddress(body.address, domain))
    return jsonError("Not a newsletter address of this server.", 400);
  await sourcesDataService.addSource({
    homeUrl: newsletterHomeUrl(config, request),
    kind: "email",
    reservedBy: user.id,
    url: body.address,
  });
  return json(successResponse, { success: true });
}

async function postSubscribeHandler(
  {
    body,
    request,
    user,
  }: {
    body: typeof subscribeRequest.infer;
    request: Request;
    user: AuthedUser;
  },
  {
    config,
    feedRequests,
    outboundFetchBudget,
    sourceJobs,
    userSourcesDataService,
  }: FeedRouteServices,
) {
  await outboundFetchBudget.consume(user.id);
  const { sourceUrl } = body;
  const isEmail = sourceUrl.kind === "email";
  const { mailDomain } = config;
  if (isEmail && !mailDomain)
    return jsonError("Email subscriptions are not allowed.", 400);
  const cached: { link?: string; snapshot?: string } = isEmail
    ? {}
    : await feedRequests
        .previewSnapshot(user.id, sourceUrl.value)
        .catch((error: unknown) => {
          console.error(
            `Preview snapshot lookup failed for ${sourceUrl.value}:`,
            error,
          );
          return {};
        });
  const subscription = await userSourcesDataService.addSourceToUser(user.id, {
    initializationSnapshot: cached.snapshot ?? null,
    name: body.sourceName,
    parentId: body.sourceFolder,
    url: sourceUrl.value,
    ...(isEmail && mailDomain
      ? {
          homeUrl: newsletterHomeUrl(config, request),
          kind: "email",
          minted: isMintedNewsletterAddress(sourceUrl.value, mailDomain),
        }
      : { homeUrl: cached.link, kind: "feed" }),
  });
  if (!subscription) return jsonError("Invalid folder", 400);
  if (subscription === "refused") return jsonError(invalidRequestMessage, 422);
  const sourceId = subscription.source.id;
  if (subscription.initialized === true)
    return json(subscriptionResponse, { sourceId });

  if (!isEmail) {
    sourceJobs.discoverWebSub(sourceId).catch((error: unknown) => {
      console.error(
        `WebSub discovery enqueue failed for source ${sourceId}:`,
        error,
      );
    });
  }

  const snapshot = subscription.initializationSnapshot;
  const lease =
    await userSourcesDataService.withSubscriptionInitializationLease(
      subscription.subscriptionId,
      async () => {
        if (isEmail) return;
        if (snapshot === null) {
          await sourceJobs.fetchSubscribed([sourceId]);
          return;
        }
        const imported = await feedRequests
          .importSnapshot(sourceId, sourceUrl.value, snapshot)
          .catch(async (error: unknown) => {
            console.error(
              `Stored preview import failed for source ${sourceId}; queueing a fetch:`,
              error,
            );
            await sourceJobs.fetchSubscribed([sourceId]);
            return undefined;
          });
        if (imported && "invalid" in imported)
          throw new Error("Stored subscription snapshot is invalid");
      },
    );
  if (lease.outcome === "in-progress")
    return jsonError("Subscription initialization in progress", 409);

  return json(subscriptionResponse, { sourceId });
}

async function readCappedPushBody(request: Request) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumFeedBodyBytes)
    return undefined;

  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumFeedBodyBytes) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const webSubRoutes = ({ sourceJobs, websubStateService }: FeedRouteServices) =>
  new Elysia()
    .get(
      webSubCallbackPath(":token"),
      { query: websubVerificationQuery },
      async ({ params, query, status }) => {
        const source = await websubStateService.findSourceByWebSubCallbackToken(
          params.token,
        );
        if (!source) return status(404);
        if (query["hub.topic"] !== source.websubTopicUrl) return status(404);
        if (query["hub.mode"] === "denied") {
          await websubStateService.markWebSubFailed(source.id);
          return new Response(null, { status: 204 });
        }
        const challenge = query["hub.challenge"];
        if (query["hub.mode"] !== "subscribe" || !challenge) return status(404);

        const leaseSeconds = resolveLeaseSeconds(query["hub.lease_seconds"]);
        await websubStateService.markWebSubVerified(
          source.id,
          new Date(Date.now() + leaseSeconds * 1_000),
        );
        return new Response(challenge, {
          headers: { "Content-Type": "text/plain" },
        });
      },
    )
    .post(webSubCallbackPath(":token"), async ({ params, request, status }) => {
      const source = await websubStateService.findSourceByWebSubCallbackToken(
        params.token,
      );
      if (!source?.websubSecret) return status(404);

      const body = await readCappedPushBody(request);
      if (!body) return status(413);
      const signature =
        request.headers.get("x-hub-signature-256") ??
        request.headers.get("x-hub-signature");
      if (!verifyHubSignature(source.websubSecret, signature, body))
        return status(403);

      await sourceJobs.push(source, body, request.headers);
      return json(successResponse, { success: true });
    });

const signedInRoutes = (services: FeedRouteServices) =>
  new Elysia()
    .use(createAuthPlugin(services))
    .get("/api/favicon/:id", (ctx) => getFaviconHandler(ctx, services))
    .get(
      "/api/find",
      { query: findQuery },
      async ({ query, request, user }) => {
        await services.outboundFetchBudget.consume(user.id);
        const reply = await services.feedRequests.find(
          query.link,
          request.signal,
        );
        if ("invalid" in reply) return jsonError("Invalid feed url", 400);
        return json(foundFeedsResponse, reply.feeds);
      },
    )
    .get(
      "/api/websub",
      { query: previewQuery },
      async ({ query, request, user }) => {
        await services.outboundFetchBudget.consume(user.id);
        return json(
          webSubProbeResponse,
          await services.feedRequests.probeWebSub(
            query.feedUrl,
            request.signal,
          ),
        );
      },
    )
    .get(
      "/api/preview",
      { query: previewQuery },
      async ({ query, request, user }) => {
        await services.outboundFetchBudget.consume(user.id);
        const reply = await services.feedRequests.preview(
          user.id,
          query.feedUrl,
          request.signal,
        );
        if ("preview" in reply) return json(previewResponse, reply.preview);
        const error = classifyFetchFailure(reply.failure).sentence;
        return json(errorResponse, { detail: reply.failure, error }, 400);
      },
    )
    .post("/api/subscribe", { body: subscribeRequest }, (ctx) =>
      postSubscribeHandler(ctx, services),
    )
    .post(
      "/api/newsletter-address",
      { body: newsletterAddressRequest },
      (ctx) => postNewsletterAddressHandler(ctx, services),
    )
    .post("/api/source/refresh", { body: refreshSourceRequest }, (ctx) =>
      postRefreshSourceHandler(ctx, services),
    )
    .post(
      "/api/options/opml",
      { body: type({ [opmlUploadField]: type.instanceOf(File) }) },
      async ({ body, user }) => {
        if (body.opml.size > maximumOpmlBytes)
          return jsonError("File is too large", 413);
        const reply = await services.feedRequests.parseOpml(
          new Uint8Array(await body.opml.arrayBuffer()),
        );
        if ("invalid" in reply) {
          const message =
            reply.invalid === "file" ? "Invalid file" : "Invalid OPML";
          return jsonError(message, 400);
        }
        await services.opmlImportService.insertTree(
          user.id,
          reply.tree,
          reply.contentHash,
        );
        return json(successResponse, { success: true });
      },
    )
    .get("/api/options/opml", async ({ user }) => {
      const [folders, sources] = await Promise.all([
        services.foldersDataService.getUserFolders(user.id),
        services.userSourcesDataService.getUserSources(user.id),
      ]);
      const opml = buildOpml(
        "FeedFathom subscriptions",
        subscriptionTree(folders, sources),
      );
      return new Response(opml, {
        headers: {
          "content-disposition":
            'attachment; filename="feedfathom-subscriptions.opml"',
          "content-type": "text/x-opml; charset=utf-8",
        },
      });
    });

export const createFeedRoutes = (services: FeedRouteServices) =>
  new Elysia().use(webSubRoutes(services)).use(signedInRoutes(services));
