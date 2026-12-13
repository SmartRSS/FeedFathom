import type { HttpResponse } from "#platform/http/http-client.ts";
import type { ArticleImporter } from "#features/feeds/article-import.ts";
import type { FeedParser } from "#features/feeds/feed-parser.ts";
import type { FeedPreviewCache } from "#features/feeds/feed-preview-cache.ts";
import type { OpmlNode } from "#features/feeds/opml-types.ts";
import { scope, type } from "arktype";
import { isNoAnswerError } from "#platform/http/http-deferred-error.ts";
import {
  checked,
  type WorkerRequestHandler,
  type WorkerRequests,
} from "#platform/worker-requests.ts";
import {
  foundFeedsResponse,
  previewResponse,
  webSubProbeResponse,
} from "#shared/contracts/responses.ts";
import { openRssSuggestion } from "#shared/scanners/scanner.ts";
import { decodeHtml } from "#shared/util/decode-body.ts";
import { plainText } from "#shared/validation/arktype-policy.ts";
import { extractArticle } from "#features/feeds/extract-article.ts";
import {
  type FeedPreview,
  mapFeedToArticles,
} from "#features/feeds/feed-mapper.ts";
import {
  deserializeFeedPreview,
  serializeFeedPreview,
} from "#features/feeds/feed-preview-cache.ts";
import { scanHtml } from "#features/feeds/html-scanner.ts";
import { parseOpml } from "#features/feeds/opml-parser.ts";

enum FeedRequestName {
  Find = "FIND_FEEDS",
  ProbeWebSub = "PROBE_WEBSUB",
  ImportSnapshot = "IMPORT_SNAPSHOT",
  ParseOpml = "PARSE_OPML",
  Preview = "PREVIEW_FEED",
  PreviewSnapshot = "PREVIEW_SNAPSHOT",
  Sanitize = "SANITIZE_ARTICLE",
}

const positiveId = type("number.integer >= 1");

const previewRequest = type({
  "+": "reject",
  feedUrl: "string",
  userId: positiveId,
});
const previewReply = type({ "+": "reject", failure: "string" }, "|", {
  "+": "reject",
  preview: previewResponse,
}).onDeepUndeclaredKey("reject");

const previewSnapshotReply = type({
  "+": "reject",
  "link?": "string",
  "snapshot?": "string",
});

const findRequest = type({ "+": "reject", link: "string" });
const findReply = type({ "+": "reject", feeds: foundFeedsResponse }, "|", {
  "+": "reject",
  invalid: "true",
}).onDeepUndeclaredKey("reject");

const webSubProbeRequest = type({ "+": "reject", feedUrl: "string" });

const importSnapshotRequest = type({
  "+": "reject",
  feedUrl: "string",
  snapshot: "string",
  sourceId: positiveId,
});
const importSnapshotReply = type({ "+": "reject", imported: "true" }, "|", {
  "+": "reject",
  invalid: "true",
});

const sanitizeRequest = type({ "+": "reject", content: "string" });
const sanitizeReply = type({ "+": "reject", content: "string" });

const opmlRequest = type({ "+": "reject", opml: "string" });
const opmlTree = scope({
  folder: {
    "+": "reject",
    children: "node[]",
    name: "string",
    type: "'folder'",
  },
  node: "folder | source",
  reply: [
    { "+": "reject", contentHash: "string", tree: "node[]" },
    "|",
    { "+": "reject", invalid: "'file' | 'opml'" },
  ],
  source: {
    "+": "reject",
    homeUrl: "string",
    name: "string",
    type: "'source'",
    xmlUrl: "string",
  },
}).export();

const isImportableSnapshot = (preview: FeedPreview) =>
  !preview.truncated || preview.feed !== undefined;

function completePreview({
  feed,
  finalUrl,
  ...preview
}: FeedPreview): FeedPreview | undefined {
  if (!preview.truncated) return preview;
  if (!feed) return undefined;
  return {
    ...preview,
    articles: mapFeedToArticles(feed, preview.feedUrl, {
      baseUrl: finalUrl,
    }),
    truncated: false,
  };
}

const sanitize = async (data: unknown) => {
  const { content } = checked(sanitizeRequest, data, "sanitize request");
  return { content: extractArticle(content) };
};

const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

const parseOpmlUpload = async (data: unknown) => {
  const { opml } = checked(opmlRequest, data, "OPML request");
  const bytes = Buffer.from(opml, "base64");
  let tree: OpmlNode[];
  try {
    const content = fatalUtf8Decoder.decode(bytes);
    if (!plainText.allows(content)) return { invalid: "file" };
    tree = parseOpml(content);
  } catch {
    return { invalid: "opml" };
  }
  const contentHash = new Bun.CryptoHasher("sha256")
    .update(bytes)
    .digest("hex");
  return { contentHash, tree };
};

export type WebSubProbe = {
  parseUrl(
    url: string,
    options?: { metadataOnly?: boolean; signal?: AbortSignal | undefined },
  ): Promise<{ websub?: unknown }>;
};

export class FeedRequests {
  constructor(
    private readonly workerRequests: Pick<WorkerRequests, "request">,
  ) {}

  async preview(userId: number, feedUrl: string, signal?: AbortSignal) {
    return checked(
      previewReply,
      await this.workerRequests.request(
        FeedRequestName.Preview,
        { feedUrl, userId },
        signal,
      ),
      "preview reply",
    );
  }

  async previewSnapshot(userId: number, feedUrl: string) {
    return checked(
      previewSnapshotReply,
      await this.workerRequests.request(FeedRequestName.PreviewSnapshot, {
        feedUrl,
        userId,
      }),
      "preview snapshot reply",
    );
  }

  async find(link: string, signal?: AbortSignal) {
    return checked(
      findReply,
      await this.workerRequests.request(FeedRequestName.Find, { link }, signal),
      "find reply",
    );
  }

  async probeWebSub(feedUrl: string, signal?: AbortSignal) {
    return checked(
      webSubProbeResponse,
      await this.workerRequests.request(
        FeedRequestName.ProbeWebSub,
        { feedUrl },
        signal,
      ),
      "WebSub probe reply",
    );
  }

  async importSnapshot(sourceId: number, feedUrl: string, snapshot: string) {
    return checked(
      importSnapshotReply,
      await this.workerRequests.request(FeedRequestName.ImportSnapshot, {
        feedUrl,
        snapshot,
        sourceId,
      }),
      "snapshot import reply",
    );
  }

  async parseOpml(upload: Uint8Array) {
    return checked(
      opmlTree.reply,
      await this.workerRequests.request(FeedRequestName.ParseOpml, {
        opml: Buffer.from(upload).toString("base64"),
      }),
      "OPML reply",
    );
  }

  async sanitize(content: string) {
    return checked(
      sanitizeReply,
      await this.workerRequests.request(FeedRequestName.Sanitize, { content }),
      "sanitize reply",
    ).content;
  }
}

export type FeedRequestHandlerServices = {
  articleImporter: Pick<ArticleImporter, "recordFetch">;
  feedParser: Pick<FeedParser, "preview"> & WebSubProbe;
  feedPreviewCache: Pick<FeedPreviewCache, "get" | "save">;
  httpClient: {
    get(
      url: string,
      options: { signal?: AbortSignal | undefined },
    ): Promise<Pick<HttpResponse, "data" | "headers" | "url">>;
  };
};

export function createFeedRequestHandlers({
  articleImporter,
  feedParser,
  feedPreviewCache,
  httpClient,
}: FeedRequestHandlerServices): [string, WorkerRequestHandler][] {
  const preview = async (data: unknown, signal?: AbortSignal) => {
    const { feedUrl, userId } = checked(
      previewRequest,
      data,
      "preview request",
    );
    const source = await feedParser.preview(feedUrl, signal);
    if ("failure" in source) return { failure: source.failure };
    await feedPreviewCache.save(userId, feedUrl, source);
    return {
      preview: {
        articles: source.articles.map((article) => ({
          author: article.author,
          content: extractArticle(article.content, article.contentBaseUrl),
          enclosures: article.enclosures,
          publishedAt: article.publishedAt.toJSON(),
          title: article.title,
          url: article.url,
        })),
        description: source.description,
        feedUrl: source.feedUrl,
        link: source.link,
        title: source.title,
        truncated: source.truncated ?? false,
      },
    };
  };

  const previewSnapshot = async (data: unknown) => {
    const { feedUrl, userId } = checked(
      previewRequest,
      data,
      "preview snapshot request",
    );
    const cached = await feedPreviewCache.get(userId, feedUrl);
    if (!cached) return {};
    return {
      ...(cached.link === undefined ? {} : { link: cached.link }),
      ...(isImportableSnapshot(cached)
        ? { snapshot: serializeFeedPreview(cached) }
        : {}),
    };
  };

  const find = async (data: unknown, signal?: AbortSignal) => {
    const { link } = checked(findRequest, data, "find request");
    try {
      const response = await httpClient.get(link, { signal });
      const html = decodeHtml(
        new Uint8Array(response.data),
        response.headers.get("content-type"),
      );
      const feeds = scanHtml(response.url, html);
      if (!feeds.length)
        return {
          feeds: [{ ...openRssSuggestion(response.url), websub: false }],
        };
      return {
        feeds: feeds.map(({ title, url }) => ({ title, url, websub: false })),
      };
    } catch (error: unknown) {
      if (isNoAnswerError(error)) throw error;
      return { invalid: true };
    }
  };

  const probeWebSub = async (data: unknown, signal?: AbortSignal) => {
    const { feedUrl } = checked(
      webSubProbeRequest,
      data,
      "WebSub probe request",
    );
    try {
      const metadata = await feedParser.parseUrl(feedUrl, {
        metadataOnly: true,
        signal,
      });
      return { websub: metadata.websub !== undefined };
    } catch {
      return { websub: false };
    }
  };

  const importSnapshot = async (data: unknown) => {
    const { feedUrl, snapshot, sourceId } = checked(
      importSnapshotRequest,
      data,
      "snapshot import request",
    );
    const stored = deserializeFeedPreview(snapshot, feedUrl);
    const complete = stored && completePreview(stored);
    if (!complete) return { invalid: true };
    await articleImporter.recordFetch(sourceId, complete.articles, {
      alwaysRecount: true,
      cached: true,
      freshUntil: complete.freshUntil,
      trigger: "poll",
    });
    return { imported: true };
  };

  return [
    [FeedRequestName.Find, find],
    [FeedRequestName.ProbeWebSub, probeWebSub],
    [FeedRequestName.ImportSnapshot, importSnapshot],
    [FeedRequestName.ParseOpml, parseOpmlUpload],
    [FeedRequestName.Preview, preview],
    [FeedRequestName.PreviewSnapshot, previewSnapshot],
    [FeedRequestName.Sanitize, sanitize],
  ];
}
