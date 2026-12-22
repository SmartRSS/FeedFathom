import { describe, expect, test } from "bun:test";
import {
  clampToPollFloor,
  nextPollAt,
  type PollHints,
} from "../source-schedule-policy.ts";

describe("clampToPollFloor", () => {
  const now = Date.UTC(2026, 0, 1);

  test("pushes a request in the past out to the floor", () => {
    expect(clampToPollFloor(new Date(now - 86_400_000), now).getTime()).toBe(
      now + 300_000,
    );
  });

  test("a request at or past the floor is unchanged", () => {
    for (const requested of [now + 300_000, now + 3_600_000]) {
      expect(clampToPollFloor(new Date(requested), now).getTime()).toBe(
        requested,
      );
    }
  });

  test("nothing requested waits half an hour", () => {
    expect(clampToPollFloor(undefined, now).getTime()).toBe(now + 1_800_000);
  });
});

const all = (count: number) => new Set(Array.from({ length: count }).keys());

describe("nextPollAt", () => {
  const minute = 60_000;
  const hour = 60 * minute;
  const thursdayNoon = Date.UTC(2026, 0, 1, 12);
  const wait = (freshForMs: null | number, hints: Partial<PollHints> = {}) =>
    nextPollAt(
      freshForMs === null ? null : thursdayNoon + freshForMs,
      { intervalMs: 0, skipDays: new Set(), skipHours: new Set(), ...hints },
      thursdayNoon,
    ) - thursdayNoon;

  test.each<[string, null | number, number, number]>([
    ["nothing said", null, 0, 30 * minute],
    ["headers alone", 10 * minute, 0, 10 * minute],
    ["the feed alone", null, 60 * minute, 60 * minute],
    ["the longer of the two", 90 * minute, 60 * minute, 90 * minute],
    ["a wait under the floor", minute, 0, 5 * minute],
    ["a feed that updates yearly", null, 365 * 24 * hour, 7 * 24 * hour],
  ])("%s", (_case, freshForMs, intervalMs, expected) => {
    expect(wait(freshForMs, { intervalMs })).toBe(expected);
  });

  test("moves past the hours and days the feed skips", () => {
    expect(wait(null, { skipHours: new Set([12, 13]) })).toBe(2 * hour);
    expect(wait(null, { skipDays: new Set([4, 5]) })).toBe(36 * hour);
    expect(
      wait(null, { skipDays: new Set([4]), skipHours: new Set([0, 1]) }),
    ).toBe(14 * hour);
  });

  test("a feed that skips every hour or every day is polled anyway", () => {
    expect(wait(null, { skipHours: all(24) })).toBe(30 * minute);
    expect(wait(null, { skipDays: all(7) })).toBe(30 * minute);
  });
});
