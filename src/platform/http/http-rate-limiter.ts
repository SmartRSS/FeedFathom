import {
  HttpDeferredError,
  HttpPacedError,
} from "#platform/http/http-deferred-error.ts";
import type { RequestDeadline } from "#platform/http/request-deadline.ts";

const blockedPrefix = "http-blocked:";
const lastRequestPrefix = "http-last-request:";
const interactivePrefix = "http-interactive:";
const fallbackBlockMs = 5 * 60_000;
const maximumBlockMs = 7 * 24 * 60 * 60_000;
const waiterGraceMs = 1_000;
const turnPrefix = "http-next-turn:";

export type HostIntervals = { background: number; interactive: number };

export const defaultIntervals: Readonly<HostIntervals> = Object.freeze({
  background: 10_000,
  interactive: 1_000,
});

const reserveScript = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local last = tonumber(redis.call('GET', KEYS[1]))
if last and now - last < tonumber(ARGV[1]) then
  return last + tonumber(ARGV[1]) - now
end
redis.call('SET', KEYS[1], now, 'PX', ARGV[2])
return 0`;

const blockScript = `
local current = tonumber(redis.call('GET', KEYS[1])) or 0
local longest = math.max(current, tonumber(ARGV[1]))
local value = string.format('%d', longest)
redis.call('SET', KEYS[1], value, 'PXAT', value)
return longest`;

export const reserveSlotScript = `
local gap = tonumber(ARGV[2])
local slot = tonumber(ARGV[1])
for _, key in ipairs(KEYS) do
  slot = math.max(slot, (tonumber(redis.call('GET', key)) or 0) + gap)
end
for _, key in ipairs(KEYS) do
  redis.call('SET', key, string.format('%d', slot), 'PXAT', string.format('%d', slot + gap))
end
return slot`;

export const slotGapMs = (intervals: HostIntervals): number =>
  intervals.background + 2_000;

const registerWaiterScript = `
redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end`;

const releaseWaiterScript = `
local waiters = tonumber(redis.call('GET', KEYS[1]))
if not waiters then return 0 end
if waiters <= 1 then return redis.call('DEL', KEYS[1]) end
return redis.call('DECR', KEYS[1])`;

type RateLimitRedis = {
  get(key: string): Promise<null | string>;
  send(command: "EVAL", args: string[]): Promise<unknown>;
};

export function retryAtFrom(
  retryAfter: null | string,
  now = Date.now(),
): number {
  if (!retryAfter?.trim()) return now + fallbackBlockMs;

  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return now + seconds * 1_000;
  const date = Date.parse(retryAfter);
  return Number.isFinite(date) ? date : now + fallbackBlockMs;
}

const resetEpochThresholdSeconds = 1e9;
const resetEpochThresholdMilliseconds = 1e12;

function resetInstant(reset: number, now: number): number | undefined {
  if (!Number.isFinite(reset) || reset < 0) return undefined;
  let instant = reset * 1_000;
  if (reset < resetEpochThresholdSeconds) instant += now;
  else if (reset >= resetEpochThresholdMilliseconds) instant = reset;
  return instant > now ? instant : undefined;
}

export function rateLimitBlockUntil(
  headers: Headers,
  now = Date.now(),
): number | undefined {
  const remainingHeader =
    headers.get("ratelimit-remaining") ?? headers.get("x-ratelimit-remaining");
  const resetHeader =
    headers.get("ratelimit-reset") ?? headers.get("x-ratelimit-reset");
  if (!remainingHeader?.trim() || !resetHeader?.trim()) return undefined;

  const remaining = Number(remainingHeader);
  if (!Number.isFinite(remaining) || remaining > 1) return undefined;
  return resetInstant(Number(resetHeader), now);
}

export function retryAtOfRefusal(headers: Headers, now = Date.now()): number {
  const retryAfter = headers.get("retry-after");
  const reset = rateLimitBlockUntil(headers, now);
  if (reset === undefined) return retryAtFrom(retryAfter, now);
  if (!retryAfter?.trim()) return reset;
  return Math.max(reset, retryAtFrom(retryAfter, now));
}

export type Priority = "background" | "interactive";

export class HttpRateLimiter {
  constructor(
    private readonly redis: RateLimitRedis,
    private readonly intervals = defaultIntervals,
  ) {}

  async reserve(
    hostname: string,
    priority: Priority,
    deadline: RequestDeadline,
  ): Promise<void> {
    if (priority === "background") {
      const until = await this.blockedUntil(hostname, deadline);
      if (until > Date.now()) throw new HttpDeferredError(until);
      const waiters = Number(
        (await deadline.run(
          this.redis.get(`${interactivePrefix}${hostname}`),
        )) ?? "0",
      );
      if (waiters > 0) {
        throw await this.pacedToTurn(
          hostname,
          this.intervals.background,
          deadline,
        );
      }
      const wait = await this.reserveGap(hostname, "background", deadline);
      if (wait > 0) throw await this.pacedToTurn(hostname, wait, deadline);
      return;
    }

    const waitersKey = `${interactivePrefix}${hostname}`;
    let waiting = false;
    try {
      /* eslint-disable no-await-in-loop -- Another waiter can take the clock between attempts. */
      for (;;) {
        const until = await this.blockedUntil(hostname, deadline);
        if (until >= deadline.endsAt) throw new HttpDeferredError(until);
        if (until > Date.now()) {
          await deadline.sleep(until - Date.now());
          continue;
        }
        const wait = await this.reserveGap(hostname, "interactive", deadline);
        if (wait === 0) return;
        if (Date.now() + wait >= deadline.endsAt) {
          throw new HttpPacedError(Date.now() + wait);
        }
        if (!waiting) {
          await deadline.run(
            this.redis.send("EVAL", [
              registerWaiterScript,
              "1",
              waitersKey,
              (deadline.endsAt - Date.now() + waiterGraceMs).toString(),
            ]),
          );
          waiting = true;
        }
        await deadline.sleep(wait);
      }
      /* eslint-enable no-await-in-loop */
    } finally {
      if (waiting) {
        void this.redis
          .send("EVAL", [releaseWaiterScript, "1", waitersKey])
          .catch(() => undefined);
      }
    }
  }

  private async pacedToTurn(
    hostname: string,
    wait: number,
    deadline: RequestDeadline,
  ): Promise<HttpPacedError> {
    const turn = await deadline.run(
      this.redis.send("EVAL", [
        reserveSlotScript,
        "1",
        `${turnPrefix}${hostname}`,
        Math.ceil(Date.now() + wait).toString(),
        slotGapMs(this.intervals).toString(),
      ]),
    );
    return new HttpPacedError(Number(turn));
  }

  private async reserveGap(
    hostname: string,
    priority: Priority,
    deadline: RequestDeadline,
  ): Promise<number> {
    return Number(
      await deadline.run(
        this.redis.send("EVAL", [
          reserveScript,
          "1",
          `${lastRequestPrefix}${hostname}`,
          this.intervals[priority].toString(),
          this.intervals.background.toString(),
        ]),
      ),
    );
  }

  private async blockedUntil(
    hostname: string,
    deadline: RequestDeadline,
  ): Promise<number> {
    return Number.parseInt(
      (await deadline.run(this.redis.get(`${blockedPrefix}${hostname}`))) ??
        "0",
      10,
    );
  }

  async block(
    hostname: string,
    until: number,
    deadline: RequestDeadline,
  ): Promise<number> {
    const now = Date.now();
    const retryAt = Math.ceil(
      Math.min(Math.max(until, now), now + maximumBlockMs),
    );
    return Number(
      await deadline.run(
        this.redis.send("EVAL", [
          blockScript,
          "1",
          `${blockedPrefix}${hostname}`,
          retryAt.toString(),
        ]),
      ),
    );
  }
}
