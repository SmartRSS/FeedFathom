import { Readable } from "node:stream";
import { afterEach, describe, expect, test } from "bun:test";
import type { HttpRateLimiter } from "#platform/http/http-rate-limiter.ts";
import { RedirectPolicy } from "#platform/http/redirect-policy.ts";
import {
  HttpPolicyError,
  type NativeHttpResponse,
} from "#platform/http/http-native-transport.ts";
import {
  HttpDeferredError,
  HttpPacedError,
} from "#platform/http/http-deferred-error.ts";
import { RequestDeadline } from "#platform/http/request-deadline.ts";

const nativeResponse = (
  status: number,
  location?: string,
  url = "https://a.test/start",
): NativeHttpResponse => {
  const body = Readable.from([]);
  return {
    body,
    destroy() {
      body.destroy();
    },
    headers: new Headers(location ? { location } : {}),
    status,
    url,
  };
};

const limiter = () => {
  const reserved: string[] = [];
  const fake: Pick<HttpRateLimiter, "reserve"> = {
    reserve: async (hostname: string) => {
      reserved.push(hostname);
    },
  };
  return { fake, reserved };
};

const policy = (responses: NativeHttpResponse[]) => {
  const { fake, reserved } = limiter();
  const requested: string[] = [];
  const transport = (url: string) => {
    requested.push(url);
    return Promise.resolve(responses.shift() ?? nativeResponse(200));
  };
  return {
    policy: new RedirectPolicy(fake, transport),
    requested,
    reserved,
  };
};

const deadlines: RequestDeadline[] = [];
const deadline = () => {
  const created = new RequestDeadline(5_000);
  deadlines.push(created);
  return created;
};

afterEach(() => {
  for (const created of deadlines.splice(0)) created.dispose();
});

const pacedAfter = (free: number) => {
  let reserved = 0;
  return new RedirectPolicy(
    {
      reserve: async () => {
        if (reserved++ >= free) throw new HttpPacedError(1_000);
      },
    },
    async () => nativeResponse(302, "https://a.test/other"),
  )
    .follow("https://a.test/start", new Headers(), "background", deadline())
    .catch((error: unknown) => error);
};

describe("RedirectPolicy", () => {
  test("a direct answer with no redirects reports not permanent", async () => {
    const { policy: subject } = policy([nativeResponse(200)]);

    const result = await subject.follow(
      "https://a.test/start",
      new Headers(),
      "interactive",
      deadline(),
    );
    expect(result.permanent).toBe(false);
    expect(result.response.status).toBe(200);
  });

  test("a chain of permanent hops reports permanent", async () => {
    const { policy: subject } = policy([
      nativeResponse(301, "https://b.test/moved", "https://a.test/start"),
      nativeResponse(308, "/final", "https://b.test/moved"),
      nativeResponse(200, undefined, "https://b.test/final"),
    ]);

    const result = await subject.follow(
      "https://a.test/start",
      new Headers(),
      "interactive",
      deadline(),
    );
    expect(result.permanent).toBe(true);
    expect(result.response.url).toBe("https://b.test/final");
  });

  test("one temporary hop makes the whole chain temporary", async () => {
    for (const temporary of [302, 303, 307]) {
      const { policy: subject } = policy([
        nativeResponse(301, "https://a.test/wobble"),
        nativeResponse(temporary, "https://a.test/final"),
        nativeResponse(200),
      ]);

      // oxlint-disable-next-line eslint/no-await-in-loop
      const result = await subject.follow(
        "https://a.test/start",
        new Headers(),
        "interactive",
        deadline(),
      );
      expect(result.permanent).toBe(false);
    }
  });

  test("a chain longer than six hops gives up", async () => {
    const { policy: subject, requested } = policy([
      nativeResponse(301, "https://a.test/r2"),
      nativeResponse(301, "https://a.test/r3"),
      nativeResponse(301, "https://a.test/r4"),
      nativeResponse(301, "https://a.test/r5"),
      nativeResponse(301, "https://a.test/r6"),
      nativeResponse(301, "https://a.test/r7"),
    ]);

    await expect(
      subject.follow(
        "https://a.test/start",
        new Headers(),
        "interactive",
        deadline(),
      ),
    ).rejects.toBeInstanceOf(HttpPolicyError);
    expect(requested).toHaveLength(6);
  });

  test("a redirect back to a visited URL gives up without asking it again", async () => {
    const { policy: subject, requested } = policy([
      nativeResponse(302, "https://a.test/other"),
      nativeResponse(302, "https://a.test/start"),
    ]);

    await expect(
      subject.follow(
        "https://a.test/start",
        new Headers(),
        "background",
        deadline(),
      ),
    ).rejects.toBeInstanceOf(HttpPolicyError);
    expect(requested).toEqual(["https://a.test/start", "https://a.test/other"]);
  });

  test("only a fetch that has sent nothing yet reports pacing", async () => {
    expect(await pacedAfter(0)).toBeInstanceOf(HttpPacedError);
    const afterOneRequest = await pacedAfter(1);
    expect(afterOneRequest).toBeInstanceOf(HttpDeferredError);
    expect(afterOneRequest).not.toBeInstanceOf(HttpPacedError);
  });
});
