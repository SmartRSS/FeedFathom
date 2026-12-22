import { type, type Traversal } from "arktype";
import {
  base64Pattern,
  maxRelayPayloadChars,
} from "#shared/contracts/mail-relay.ts";
import { maxEmailAddressLength } from "#shared/validation/address-shape.ts";
import {
  jsonDate,
  normalizedEmailAddress,
  normalizedNonblankString,
  normalizedSubscriptionTarget,
  normalizedWebUrl,
} from "#shared/validation/arktype-policy.ts";

import { maximumMarkedArticles, maximumRequestIds } from "./limits.ts";
import type { SourceSort } from "./source-sort.ts";

export const opmlUploadField = "opml";

const id = type("number.integer >= 1");
const uniqueIds = (ids: readonly number[], ctx: Traversal) =>
  new Set(ids).size === ids.length || ctx.mustBe("unique");
const idList = id.array().atMostLength(maximumRequestIds).narrow(uniqueIds);
const markedArticleIds = id
  .array()
  .atLeastLength(1)
  .atMostLength(maximumMarkedArticles)
  .narrow(uniqueIds);
const mailEnvelopeValue = type("string")
  .atMostLength(maxEmailAddressLength)
  .matching(/\S/);
const normalizedMailEnvelopeValue = mailEnvelopeValue.pipe((value) =>
  value.trim(),
);
const normalizedMailRecipient = mailEnvelopeValue.pipe((value) =>
  value.trim().toLowerCase(),
);
const searchTerms = type("string <= 200")
  .matching(/\S/)
  .pipe((value) => value.trim());
const idQueryTransform = id.or(type(/^\d+$/).pipe(Number).to(id));

export const articleQuery = type({ "+": "delete", article: idQueryTransform });
export const articleFilter = type("'unread' | 'read' | 'all'");
export const articlesRequest = type({
  "+": "reject",
  "cursor?": id,
  "filter?": articleFilter,
  "folder?": id,
  "query?": searchTerms,
  "revision?": "true",
  sources: idList,
  "view?": "'today'",
});
export const createFolderRequest = type({
  "+": "delete",
  name: normalizedNonblankString,
});
export const findQuery = type({ "+": "delete", link: normalizedWebUrl });
export const previewQuery = type({ "+": "delete", feedUrl: normalizedWebUrl });
export const readArticlesRequest = type({
  "+": "delete",
  articleIdList: markedArticleIds,
  read: "boolean",
});
export const removeArticlesRequest = type({
  "+": "delete",
  removedArticleIdList: markedArticleIds,
});
export const removeFolderRequest = type({ "+": "delete", removeFolderId: id });
export const updateFolderRequest = type({
  "+": "delete",
  folderId: id,
  folderName: normalizedNonblankString,
});
export const removeSourceRequest = type({ "+": "delete", removeSourceId: id });
export const refreshSourceRequest = type({ "+": "delete", sourceId: id });
export const snoozeSourceRequest = type({
  "+": "delete",
  pausedUntil: jsonDate.or("null"),
  sourceId: id,
});
export const newsletterAddressRequest = type({
  "+": "delete",
  address: normalizedMailRecipient,
});
export const subscribeRequest = type({
  "+": "delete",
  sourceFolder: id.or("null"),
  sourceName: normalizedNonblankString,
  sourceUrl: normalizedSubscriptionTarget,
});
export const updateSourceRequest = type({
  "+": "delete",
  sourceFolder: id.or("null"),
  sourceId: id,
  sourceName: normalizedNonblankString,
});

export const loginRequest = type({
  "+": "delete",
  email: normalizedEmailAddress,
  password: "string > 0",
});
export const registerRequest = type({
  "+": "delete",
  "cf-turnstile-response?": type("string").matching(/\S/),
  email: normalizedEmailAddress,
  password: "string > 0",
  passwordConfirm: "string > 0",
  username: normalizedNonblankString,
}).narrow(
  (value, ctx) =>
    value.password === value.passwordConfirm ||
    ctx.reject({
      message: "Passwords must match",
      relativePath: ["passwordConfirm"],
    }),
);
export const activationParams = type({
  "+": "delete",
  token: normalizedNonblankString,
});
export const incomingMailRequest = type({
  "+": "reject",
  from: normalizedMailEnvelopeValue,
  raw: type("string")
    .atMostLength(maxRelayPayloadChars)
    .matching(base64Pattern),
  to: normalizedMailRecipient,
});

export const passwordRequest = type({
  "+": "delete",
  oldPassword: "string > 0",
  password1: "string > 0",
  password2: "string > 0",
}).narrow(
  (value, ctx) =>
    value.password1 === value.password2 ||
    ctx.reject({
      message: "Passwords must match",
      relativePath: ["password2"],
    }),
);
export const sessionParams = type({ "+": "delete", id: idQueryTransform });
export const passwordResetRequest = type({
  "+": "delete",
  email: normalizedEmailAddress,
});
export const passwordResetConfirmRequest = type({
  "+": "delete",
  password1: "string > 0",
  password2: "string > 0",
  token: normalizedNonblankString,
}).narrow(
  (value, ctx) =>
    value.password1 === value.password2 ||
    ctx.reject({
      message: "Passwords must match",
      relativePath: ["password2"],
    }),
);
export const websubVerificationQuery = type({
  "+": "delete",
  "hub.challenge?": "string > 0",
  "hub.lease_seconds?": "string",
  "hub.mode": "string",
  "hub.topic": "string",
});
export const sourceSortSchema = type
  .declare<SourceSort>()
  .type(
    "'createdAt' | 'recentFailures' | 'lastAttempt' | 'lastSuccess' | 'subscriberCount' | 'url'",
  );
export const adminQuery = type({
  "+": "delete",
  "order?": "'asc' | 'desc'",
  "sortBy?": sourceSortSchema,
});
export const sourceUrlReplacementRequest = type({
  "+": "delete",
  newUrl: normalizedWebUrl,
  oldUrl: normalizedWebUrl,
});
export const redirectDeletionRequest = type({
  "+": "delete",
  oldUrl: normalizedWebUrl,
});
