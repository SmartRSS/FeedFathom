export const pollFloorMs = 5 * 60_000;

export const failureBackoffMaxSteps = 17;

export const goneRetryMs = 7 * 24 * 60 * 60_000;

export const longestSilenceMs = 14 * 24 * 60 * 60_000;

export const webSubFallbackPollMs = 24 * 60 * 60_000;

export function clampToPollFloor(
  requested: Date | undefined,
  now: number,
): Date {
  return new Date(Math.max(requested?.getTime() ?? 0, now + pollFloorMs));
}
