import type {
  FetchTrigger,
  WebSubStatus,
} from "#platform/db/schemas/sources.ts";
import { type HttpClient } from "#platform/http/http-client.ts";
import type { Priority } from "#platform/http/http-rate-limiter.ts";
import {
  HttpDeferredError,
  HttpPacedError,
  isNoAnswerError,
} from "#platform/http/http-deferred-error.ts";
import type { RedirectMap } from "#features/feeds/redirect-map.ts";
import {
  feedFormat,
  parseFeedDocument,
} from "#features/feeds/feed-document.ts";
import {
  type FeedMapperInput,
  feedHomeUrl,
  mapFeedToArticles,
  mapFeedToPreview,
} from "#features/feeds/feed-mapper.ts";
import { lastSeenBumpThrottleHours } from "#features/feeds/retention.ts";
import { readPollHints } from "#features/feeds/poll-hints.ts";
import {
  nextPollAt,
  pollFloorMs,
} from "#features/feeds/source-schedule-policy.ts";
import type { SourcesDataService } from "#features/feeds/source-data-service.ts";
import { discoverWebSub, hasHeaderWebSubHub } from "#features/feeds/websub.ts";
import type { WebSubSubscriber } from "#features/feeds/websub-subscriber.ts";
import type { ArticleEventPublisher } from "#features/feeds/article-events.ts";
import type { ArticleImporter } from "#features/feeds/article-import.ts";
import { decodeXml } from "#shared/util/decode-body.ts";
import { httpStatusFailure } from "#shared/util/fetch-failure.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function extractJsonFeedHubUrl(text: string): string | undefined {
  if (!/"hubs"\s*:/u.test(text)) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    const hubs = isRecord(parsed) ? parsed["hubs"] : undefined;
    if (!Array.isArray(hubs) || !hubs.every(isRecord)) return undefined;
    for (const hub of hubs) {
      const url = hub["url"];
      if (hub["type"] === "WebSub" && typeof url === "string") return url;
    }
  } catch {}
  return undefined;
}

const parseFetched = async (
  {
    data,
    finalUrl,
    headers,
  }: { data: ArrayBuffer; finalUrl: string; headers: Headers },
  websub: boolean,
) => {
  const { feed, linkRels, text, websubHubUrl } = await parseFeedDocument(
    data,
    headers.get("content-type"),
    finalUrl,
    { collectLinks: websub },
  );
  return {
    feed,
    websub: websub
      ? discoverWebSub(headers, linkRels ?? text, finalUrl, websubHubUrl)
      : undefined,
  };
};

type FetchOptions = {
  priority: Priority;
  signal?: AbortSignal | undefined;
  skipCache?: boolean | undefined;
  subscribers?: number | undefined;
};

type FetchedFeed = {
  cached: boolean;
  data: ArrayBuffer;
  fetchedUrl: string;
  finalUrl: string;
  freshUntil: number;
  headers: Headers;
  originalUrl: string;
  redirectedPermanently: boolean;
};

class FeedGoneError extends Error {}

const sha256Hex = (data: ArrayBuffer): string =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

export class FeedParser {
  constructor(
    private readonly articleImporter: Pick<ArticleImporter, "recordFetch">,
    private readonly httpClient: HttpClient,
    private readonly sourcesDataService: Pick<
      SourcesDataService,
      "failSource" | "postponeSource" | "updateSourceUrl"
    > &
      Partial<
        Pick<SourcesDataService, "canSkipUnchangedBody" | "successSource">
      >,
    private readonly webSubSubscriber: Pick<
      WebSubSubscriber,
      "subscribe" | "wants"
    >,
    private readonly redirectMap: RedirectMap,
    private readonly articleEventPublisher?: Pick<
      ArticleEventPublisher,
      "publish"
    >,
  ) {}

  public async parseSource(source: {
    id: number;
    lastBodyHash?: null | string;
    skipCache?: boolean;
    subscriberCount?: number;
    trigger?: FetchTrigger;
    url: string;
    websubStatus?: WebSubStatus;
  }) {
    try {
      const wantsWebSub = this.webSubSubscriber.wants(source.websubStatus);
      const fetched = await this.fetchFeed(source.url, {
        priority: "background",
        skipCache: source.skipCache,
        subscribers: source.subscriberCount,
      });
      const { cached, finalUrl, freshUntil, headers } = fetched;
      const bodyHash = sha256Hex(fetched.data);

      const canSkipWebSub =
        !wantsWebSub ||
        (source.websubStatus === "none" && !hasHeaderWebSubHub(headers));

      if (
        canSkipWebSub &&
        source.lastBodyHash === bodyHash &&
        this.sourcesDataService.canSkipUnchangedBody &&
        this.sourcesDataService.successSource &&
        (await this.sourcesDataService.canSkipUnchangedBody(
          source.id,
          lastSeenBumpThrottleHours,
        ))
      ) {
        await this.rememberRedirect(fetched);
        await this.sourcesDataService.successSource(source.id, {
          cached,
          notBefore: new Date(freshUntil),
          trigger: source.trigger ?? "poll",
        });
        if (source.trigger === "manual")
          this.articleEventPublisher?.publish(source.id, 0);
        return;
      }

      const { feed, websub } = await this.parseFeed(fetched, wantsWebSub);
      if (websub) await this.webSubSubscriber.subscribe(source.id, websub);

      const changed = await this.articleImporter.recordFetch(
        source.id,
        mapFeedToArticles(feed, source.url, { baseUrl: finalUrl }),
        {
          alwaysRecount: source.lastBodyHash !== bodyHash,
          bodyHash,
          cached,
          freshUntil,
          homeUrl: feedHomeUrl(feed, finalUrl),
          trigger: source.trigger ?? "poll",
        },
      );
      if (source.trigger === "manual" && !changed)
        this.articleEventPublisher?.publish(source.id, 0);
    } catch (error_: unknown) {
      if (error_ instanceof HttpDeferredError) {
        const deferral =
          error_ instanceof HttpPacedError
            ? error_
            : new HttpDeferredError(
                Math.max(error_.retryAt, Date.now() + pollFloorMs),
              );
        await this.sourcesDataService.postponeSource(
          source.id,
          deferral.retryAt,
        );
      console.error(`parseSource failed for ${source.url}`, error_);

      const message = error_ instanceof Error ? error_.message : String(error_);
      await this.sourcesDataService.failSource(
        source.id,
        message,
        error_ instanceof FeedGoneError,
      );
      if (source.trigger === "manual")
        this.articleEventPublisher?.publish(source.id, 0);
    }
  }

  public async discoverAndSubscribeWebSub(
    sourceId: number,
    url: string,
    websubStatus?: WebSubStatus,
  ): Promise<void> {
    if (!this.webSubSubscriber.wants(websubStatus)) return;
    try {
      const { websub } = await this.parseUrl(url, { metadataOnly: true });
      if (websub) await this.webSubSubscriber.subscribe(sourceId, websub);
    } catch (error) {
      console.error(
        `WebSub discovery fetch failed for source ${sourceId}:`,
        error,
      );
    }
  }

  public async preview(
    sourceUrl: string,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof mapFeedToPreview> | { failure: string }> {
    try {
      const { feed, finalUrl, freshUntil } = await this.parseUrl(sourceUrl, {
        signal,
        websub: false,
      });
      return Object.assign(
        mapFeedToPreview(feed, sourceUrl, { baseUrl: finalUrl }),
        { freshUntil },
      );
    } catch (error_: unknown) {
      if (isNoAnswerError(error_)) throw error_;
      return { failure: error_ instanceof Error ? error_.message : "" };
    }
  }

  public async parseUrl(
    originalUrl: string,
    {
      metadataOnly = false,
      priority = "interactive",
      signal,
      skipCache = false,
      subscribers,
      websub = true,
    }: Partial<FetchOptions> & {
      metadataOnly?: boolean;
      websub?: boolean;
    } = {},
  ) {
    const fetched = await this.fetchFeed(originalUrl, {
      priority,
      signal,
      skipCache,
      subscribers,
    });
    const { cached, data, finalUrl, freshUntil, headers } = fetched;
    if (metadataOnly) {
      const contentType = headers.get("content-type");
      const text = decodeXml(new Uint8Array(data), contentType);
      const jsonFeedHubUrl =
        feedFormat(text, contentType) === "json"
          ? extractJsonFeedHubUrl(text)
          : undefined;
      const feed: FeedMapperInput = {
        description: null,
        items: [],
        title: null,
        url: finalUrl,
      };
      return {
        cached,
        feed,
        finalUrl,
        freshUntil,
        websub: websub
          ? discoverWebSub(headers, text, finalUrl, jsonFeedHubUrl)
          : undefined,
      };
    }
    const parsed = await this.parseFeed(fetched, websub);
    return {
      cached,
      feed: parsed.feed,
      finalUrl,
      freshUntil,
      websub: parsed.websub,
    };
  }

  private async fetchFeed(
    originalUrl: string,
    { priority, signal, skipCache = false, subscribers }: FetchOptions,
  ): Promise<FetchedFeed> {
    const fetchedUrl = await this.redirectMap.resolveUrl(originalUrl);
    try {
      const response = await this.httpClient.get(fetchedUrl, {
        priority,
        signal,
        skipCache,
        ...(subscribers === undefined ? {} : { subscribers }),
      });
      if (response.status !== 200) {
        const gone = response.status === 410 && fetchedUrl === originalUrl;
        const Failure = gone ? FeedGoneError : Error;
        throw new Failure(httpStatusFailure(fetchedUrl, response.status));
      }
      return {
        cached: response.cached,
        data: response.data,
        fetchedUrl,
        finalUrl: response.url,
        freshUntil: nextPollAt(
          response.freshUntil,
          readPollHints(response.data, response.headers.get("content-type")),
          Date.now(),
        ),
        headers: response.headers,
        originalUrl,
        redirectedPermanently: response.redirectedPermanently,
      };
    } catch (error) {
      if (!(error instanceof HttpDeferredError))
        await this.forgetRedirect(originalUrl, fetchedUrl);
      throw error;
    }
  }

  private async parseFeed(fetched: FetchedFeed, websub: boolean) {
    let parsed: Awaited<ReturnType<typeof parseFetched>>;
    try {
      parsed = await parseFetched(fetched, websub);
    } catch (error) {
      await this.forgetRedirect(fetched.originalUrl, fetched.fetchedUrl);
      throw error;
    }
    await this.rememberRedirect(fetched);
    return parsed;
  }

  private async rememberRedirect({
    fetchedUrl,
    finalUrl,
    originalUrl,
    redirectedPermanently,
  }: FetchedFeed) {
    if (finalUrl === fetchedUrl) return;
    const moved =
      redirectedPermanently &&
      (await this.sourcesDataService.updateSourceUrl(fetchedUrl, finalUrl)) !==
        "conflict";
    if (!moved) await this.mapRedirect(fetchedUrl, finalUrl);
    if (originalUrl !== fetchedUrl)
      await this.mapRedirect(originalUrl, finalUrl);
  }

  private async mapRedirect(from: string, to: string) {
    try {
      await this.redirectMap.setRedirect(from, to);
    } catch (error) {
      console.error(`Could not cache redirect ${from} -> ${to}:`, error);
    }
  }

  private async forgetRedirect(originalUrl: string, fetchedUrl: string) {
    if (originalUrl === fetchedUrl) return;
    try {
      await this.redirectMap.removeRedirect(originalUrl);
    } catch (error) {
      console.error(`Could not drop redirect from ${originalUrl}:`, error);
    }
  }
}
