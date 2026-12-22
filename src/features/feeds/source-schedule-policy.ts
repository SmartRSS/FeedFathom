export const pollFloorMs = 5 * 60_000;

const defaultPollMs = 30 * 60_000;

const pollCeilingMs = 7 * 24 * 60 * 60_000;

const hourMs = 60 * 60_000;

export type PollHints = {
  intervalMs: number;
  skipDays: ReadonlySet<number>;
  skipHours: ReadonlySet<number>;
};

export const failureBackoffMaxSteps = 17;

export const goneRetryMs = 7 * 24 * 60 * 60_000;

export const longestSilenceMs = 14 * 24 * 60 * 60_000;

export const webSubFallbackPollMs = 24 * 60 * 60_000;

export function clampToPollFloor(
  requested: Date | undefined,
  now: number,
): Date {
  return new Date(
    Math.max(requested?.getTime() ?? now + defaultPollMs, now + pollFloorMs),
  );
}

export function nextPollAt(
  freshUntil: null | number | undefined,
  { intervalMs, skipDays, skipHours }: PollHints,
  now: number,
): number {
  const asked = Math.max((freshUntil ?? 0) - now, intervalMs);
  const waitMs = Math.max(asked > 0 ? asked : defaultPollMs, pollFloorMs);
  let at = now + Math.min(waitMs, pollCeilingMs);
  if (skipDays.size > 6 || skipHours.size > 23) return at;
  for (;;) {
    const date = new Date(at);
    if (!skipDays.has(date.getUTCDay()) && !skipHours.has(date.getUTCHours()))
      return at;
    at = (Math.floor(at / hourMs) + 1) * hourMs;
  }
}
