import type {
  HttpRateLimiter,
  Priority,
} from "#platform/http/http-rate-limiter.ts";
import {
  HttpPolicyError,
  type NativeHttpResponse,
  type NativeHttpTransport,
} from "#platform/http/http-native-transport.ts";
import {
  HttpDeferredError,
  HttpPacedError,
} from "#platform/http/http-deferred-error.ts";
import type { RequestDeadline } from "#platform/http/request-deadline.ts";

const redirectStatuses: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);
const maximumRedirects = 5;

export type FetchResult = {
  permanent: boolean;
  response: NativeHttpResponse;
};

export type Validators = { headers: Headers; url: string };

export const sameUrl = (left: string, right: string): boolean =>
  URL.parse(left)?.href === URL.parse(right)?.href;

export class RedirectPolicy {
  constructor(
    private readonly rateLimiter: Pick<HttpRateLimiter, "reserve">,
    private readonly transport: NativeHttpTransport,
  ) {}

  async follow(
    url: string,
    headers: Headers,
    priority: Priority,
    deadline: RequestDeadline,
    validators?: Validators,
  ): Promise<FetchResult> {
    let next = url;
    let permanent = true;
    const visited = new Set<string>();
    /* eslint-disable no-await-in-loop -- Each redirect target comes from the previous response, and each is reserved on its own. */
    for (let redirects = 0; redirects <= maximumRedirects; redirects++) {
      const target = new URL(next);
      if (visited.has(target.href)) {
        throw new HttpPolicyError("Redirect loops back to an earlier URL");
      }
      visited.add(target.href);
      if (redirects === 0) {
        await this.rateLimiter.reserve(target.hostname, priority, deadline);
      } else {
        await this.reserveHop(target.hostname, deadline);
      }
      const sent = new Headers(headers);
      if (validators && sameUrl(next, validators.url)) {
        for (const [name, value] of validators.headers) sent.set(name, value);
      }
      const response = await deadline.run(
        this.transport(next, sent, deadline.controller.signal),
      );
      if (!redirectStatuses.has(response.status)) {
        return { permanent: redirects > 0 && permanent, response };
      }

      if (response.status !== 301 && response.status !== 308) {
        permanent = false;
      }
      const location = response.headers.get("location");
      response.destroy();
      if (!location) {
        throw new HttpPolicyError("Redirect response is missing Location");
      }
      try {
        next = new URL(location, next).toString();
      } catch {
        throw new HttpPolicyError("Redirect Location is malformed");
      }
    }
    /* eslint-enable no-await-in-loop */
    throw new HttpPolicyError("Too many redirects");
  }

  private async reserveHop(
    hostname: string,
    deadline: RequestDeadline,
  ): Promise<void> {
    try {
      await this.rateLimiter.reserve(hostname, "interactive", deadline);
    } catch (error) {
      if (error instanceof HttpPacedError)
        throw new HttpDeferredError(error.retryAt);
      throw error;
    }
  }
}
