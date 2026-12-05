import { type } from "arktype";
import { webUrl } from "#shared/validation/arktype-policy.ts";

export const refreshFaviconJobData = type({
  "deferredSince?": "number.integer >= 0",
  "firstRunAt?": "number.integer >= 0",
  "hasFavicon?": "boolean",
  homeUrl: webUrl,
  id: "number.integer >= 1",
});
export type RefreshFaviconJob = typeof refreshFaviconJobData.infer;
