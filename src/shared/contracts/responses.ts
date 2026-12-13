import { scope, type } from "arktype";
import { jsonDate } from "#shared/validation/arktype-policy.ts";

const id = type("number.integer >= 1");

export const successResponse = type({ "+": "delete", success: "true" });

export const errorResponse = type({
  "+": "reject",
  "detail?": "string",
  error: "string",
});

const sessionUser = type({
  "+": "delete",
  email: "string",
  id,
  isAdmin: "boolean",
  name: "string",
  status: "'active' | 'inactive'",
});
export const sessionResponse = type({
  "+": "delete",
  "mailDomain?": "string",
  user: sessionUser.or("null"),
});

const sessionEntry = type({
  "+": "delete",
  createdAt: jsonDate,
  current: "boolean",
  expiresAt: jsonDate,
  id,
  lastUsedAt: jsonDate,
  userAgent: "string | null",
});
export const sessionsResponse = type({
  "+": "delete",
  sessions: sessionEntry.array(),
});

export const registrationResponse = type({
  "+": "delete",
  passwordResetEnabled: "boolean",
  registrationStatus: "'FIRST_USER' | 'ENABLED' | 'DISABLED'",
  turnstileSiteKey: "string | null",
});

const tree = scope({
  failing: {
    "+": "delete",
    lastSuccess: "jsonDate | null",
    reason: "string",
  },
  folder: {
    "+": "delete",
    children: "treeNode[]",
    name: "string",
    type: "'folder'",
    uid: "string",
  },
  jsonDate,
  response: { "+": "delete", tree: "treeNode[]" },
  source: {
    "+": "delete",
    "failing?": "failing | null",
    favicon: "string | null",
    homeUrl: "string",
    kind: "'email' | 'feed' | 'websub'",
    name: "string",
    "pausedUntil?": "jsonDate | null",
    type: "'source'",
    uid: "string",
    unreadCount: "number",
    xmlUrl: "string",
  },
  treeNode: "folder | source",
}).export();
export const treeResponse = tree.response;

const articleSummaryResponse = type({
  "+": "delete",
  author: "string",
  id,
  publishedAt: jsonDate,
  read: "boolean",
  "revision?": "string | null",
  sourceId: id,
  title: "string",
  url: "string",
});
export const articlesResponse = articleSummaryResponse.array();

export const enclosureSchema = type({
  "+": "delete",
  medium: "'audio' | 'image' | 'other' | 'video'",
  mimeType: "string | null",
  thumbnail: "string | null",
  title: "string | null",
  url: "string",
});
export type Enclosure = typeof enclosureSchema.infer;

export const articleResponse = type({
  "+": "delete",
  author: "string",
  content: "string",
  "enclosures?": enclosureSchema.array(),
  guid: "string",
  id,
  lastSeenInFeedAt: jsonDate,
  publishedAt: jsonDate,
  sourceId: id,
  title: "string",
  updatedAt: jsonDate.or("null"),
  url: "string",
});

export const folderResponse = type({
  "+": "delete",
  createdAt: jsonDate,
  id,
  name: "string",
  updatedAt: jsonDate,
  userId: id,
});
export const foldersResponse = folderResponse.array();

export const foundFeedsResponse = type({
  "+": "delete",
  title: "string",
  url: "string",
  websub: "boolean | null",
}).array();

export const webSubProbeResponse = type({ "+": "delete", websub: "boolean" });

const previewArticleResponse = type({
  "+": "delete",
  author: "string",
  content: "string",
  "enclosures?": enclosureSchema.array(),
  publishedAt: jsonDate,
  title: "string",
  url: "string",
});
export const previewResponse = type({
  "+": "delete",
  articles: previewArticleResponse.array(),
  "description?": "string",
  feedUrl: "string",
  "link?": "string",
  title: "string",
  "truncated?": "boolean",
});

export const subscriptionResponse = type({ "+": "delete", sourceId: id });
export const snoozedSourceResponse = type({
  "+": "delete",
  pausedUntil: jsonDate.or("null"),
  sourceId: id,
});
export const removedArticlesResponse = id.array();
export const removedIdResponse = id;
export const updatedSourceResponse = type({ "+": "delete", sourceId: id });
export const updatedFolderResponse = type({ "+": "delete", folderId: id });

export const adminSourcesResponse = type({
  "+": "delete",
  createdAt: jsonDate,
  homeUrl: "string",
  id,
  lastAttempt: jsonDate.or("null"),
  lastFetchTrigger: "'email' | 'manual' | 'poll' | 'websub-push' | null",
  lastSuccess: jsonDate.or("null"),
  recentFailureDetails: "string",
  recentFailures: "number.integer >= 0",
  subscriberCount: "number.integer >= 0",
  url: "string",
  websubStatus: "'none' | 'pending' | 'verified' | 'failed'",
}).array();

export const redirectsResponse = type("Record<string, string>");

export type Article = typeof articleResponse.infer;
export type ArticleSummary = typeof articleSummaryResponse.infer;
export type Folder = typeof folderResponse.infer;
export type FoundFeed = (typeof foundFeedsResponse.infer)[number];
export type PreviewArticle = typeof previewArticleResponse.infer;
export type Registration = typeof registrationResponse.infer;
export type TreeNode = typeof tree.treeNode.infer;
