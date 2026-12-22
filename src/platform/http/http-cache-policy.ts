import { type } from "arktype";
import { webUrl } from "#shared/validation/arktype-policy.ts";
import type { NativeHttpResponse } from "#platform/http/http-native-transport.ts";

export const cachedMeta = type({
  "+": "reject",
  expiresAt: "number",
  headers: type(["string", "string"]).array(),
  status: "200",
  url: webUrl,
});

export type CachedMeta = typeof cachedMeta.infer;

export type CachedResponse = CachedMeta & {
  body: Buffer;
};

const maximumDeltaSeconds = 2 ** 31;

const maximumFreshnessMs = 7 * 24 * 60 * 60_000;

const freshFor = (receivedAt: number, ms: number) =>
  receivedAt + Math.min(maximumFreshnessMs, Math.max(0, ms));

export const isFresh = ({ expiresAt: expiry }: { expiresAt: number }) =>
  expiry > Date.now() && expiry <= Date.now() + maximumFreshnessMs;

export function deltaSeconds(value: string): number | undefined {
  const match = /^(?:"(\d+)"|(\d+))$/.exec(value.trim());
  if (!match) return undefined;
  return Math.min(Number(match[1] ?? match[2]), maximumDeltaSeconds);
}

export function currentAge(headers: Headers, receivedAt: number): number {
  const responseDate = Date.parse(headers.get("date") ?? "");
  const apparentAge = Number.isFinite(responseDate)
    ? Math.max(0, receivedAt - responseDate)
    : 0;
  const age = deltaSeconds(headers.get("age") ?? "") ?? 0;
  return Math.max(apparentAge, age * 1_000);
}

export function storageAllowed(headers: Headers): boolean {
  const directives = new Set(
    (headers.get("cache-control") ?? "")
      .toLowerCase()
      .split(",")
      .map((directive) => directive.trim().split("=", 1)[0]),
  );
  return !(directives.has("no-store") || headers.get("vary")?.trim() === "*");
}

export function expiresAt(
  headers: Headers,
  receivedAt = Date.now(),
): number | undefined {
  const directives = (headers.get("cache-control") ?? "")
    .split(",")
    .map((directive) => {
      const [name = "", value = ""] = directive.trim().split("=", 2);
      return [name.toLowerCase(), value.trim()] as const;
    })
    .filter(([name]) => name);
  if (directives.some(([name]) => name === "no-cache")) return receivedAt;

  const sharedMaxAge = directives.filter(([name]) => name === "s-maxage");
  const maxAgeDirectives = sharedMaxAge.length
    ? sharedMaxAge
    : directives.filter(([name]) => name === "max-age");
  if (maxAgeDirectives.length > 1) return receivedAt;

  const age = currentAge(headers, receivedAt);
  const maxAgeValue = maxAgeDirectives[0]?.[1];
  if (maxAgeValue !== undefined) {
    const maxAge = deltaSeconds(maxAgeValue);
    if (maxAge === undefined) return receivedAt;
    return freshFor(receivedAt, maxAge * 1_000 - age);
  }

  const expires = Date.parse(headers.get("expires") ?? "");
  if (!Number.isFinite(expires)) return undefined;
  const responseDate = Date.parse(headers.get("date") ?? "");
  const freshnessLifetime = Math.max(
    0,
    expires - (Number.isFinite(responseDate) ? responseDate : receivedAt),
  );
  return freshFor(receivedAt, freshnessLifetime - age);
}

export function cacheable(
  response: Pick<NativeHttpResponse, "headers" | "status" | "url">,
  body: Buffer,
  requestedUrl: string,
): CachedResponse | undefined {
  if (response.status !== 200 || !storageAllowed(response.headers))
    return undefined;
  const receivedAt = Date.now();
  const expiry = expiresAt(response.headers, receivedAt);
  const hasValidator =
    response.headers.has("etag") || response.headers.has("last-modified");
  if ((expiry === undefined || expiry <= receivedAt) && !hasValidator)
    return undefined;
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  return {
    body,
    expiresAt: expiry ?? receivedAt,
    headers: [...headers],
    status: 200,
    url: response.url || requestedUrl,
  };
}

export function refresh(cached: CachedMeta, headers: Headers): CachedMeta {
  const merged = new Headers(cached.headers);
  for (const [name, value] of headers) merged.set(name, value);
  merged.delete("set-cookie");
  if (!headers.has("age")) merged.delete("age");
  if (!headers.has("date")) merged.set("date", new Date().toUTCString());
  return {
    ...cached,
    expiresAt: expiresAt(merged) ?? Date.now(),
    headers: [...merged],
  };
}
