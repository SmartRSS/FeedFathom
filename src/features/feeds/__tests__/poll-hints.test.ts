import { expect, test } from "bun:test";
import { readPollHints } from "#features/feeds/poll-hints.ts";

const minute = 60_000;
const hour = 60 * minute;

const hintsOf = (text: string, contentType: string | null = null) => {
  const { intervalMs, skipDays, skipHours } = readPollHints(
    new Uint8Array(new TextEncoder().encode(text)).buffer,
    contentType,
  );
  return { days: [...skipDays], hours: [...skipHours], intervalMs };
};

const channel = (inner: string) =>
  `<?xml version="1.0"?><rss><channel><title>T</title>${inner}<item><ttl>999</ttl></item></channel></rss>`;

test.each<[string, string, number]>([
  ["no hint", "", 0],
  ["a ttl in minutes", "<ttl> 60 </ttl>", hour],
  ["a ttl of zero", "<ttl>0</ttl>", 0],
  ["a ttl that is no number", "<ttl>soon</ttl>", 0],
  ["an update period", "<sy:updatePeriod>\n\thourly\t</sy:updatePeriod>", hour],
  [
    "an update frequency",
    "<sy:updatePeriod>daily</sy:updatePeriod><sy:updateFrequency>4</sy:updateFrequency>",
    6 * hour,
  ],
  [
    "the longer of ttl and update period",
    "<ttl>15</ttl><sy:updatePeriod>hourly</sy:updatePeriod>",
    hour,
  ],
  ["an unknown period", "<sy:updatePeriod>often</sy:updatePeriod>", 0],
  [
    "a ttl only a comment or CDATA mentions",
    "<!-- <ttl>60</ttl> --><description><![CDATA[<ttl>60</ttl>]]></description>",
    0,
  ],
])("reads %s", (_case, inner, intervalMs) => {
  expect(hintsOf(channel(inner)).intervalMs).toBe(intervalMs);
});

test("reads skipped hours and days, with hour 24 as midnight", () => {
  const { days, hours } = hintsOf(
    channel(
      "<skipHours><hour>1</hour><hour>24</hour><hour>25</hour></skipHours><skipDays><day>Saturday</day><day>sunday</day><day>Someday</day></skipDays>",
    ),
  );

  expect(hours).toEqual([1, 0]);
  expect(days).toEqual([6, 0]);
});

test("an Atom entry's elements are not the feed's", () => {
  expect(
    hintsOf("<feed><title>T</title><entry><ttl>60</ttl></entry></feed>"),
  ).toEqual({ days: [], hours: [], intervalMs: 0 });
});

test("a JSON feed gives no hint", () => {
  expect(hintsOf('{"title":"<ttl>60</ttl>"}').intervalMs).toBe(0);
});
