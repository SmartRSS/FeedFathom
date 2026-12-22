import type { PollHints } from "#features/feeds/source-schedule-policy.ts";
import { decodeXml } from "#shared/util/decode-body.ts";

const headBytes = 16 * 1024;

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;

const updatePeriodMs: Readonly<Record<string, number>> = {
  daily: dayMs,
  hourly: hourMs,
  monthly: 30 * dayMs,
  weekly: 7 * dayMs,
  yearly: 365 * dayMs,
};

const weekdays = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

const commentOrCdata = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g;
const firstItem = /<(?:\w+:)?(?:item|entry)[\s>]/i;

const elementText = (xml: string, name: string): string =>
  new RegExp(
    `<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}\\s*>`,
    "i",
  )
    .exec(xml)?.[1]
    ?.trim() ?? "";

const positiveInteger = (value: string): number | undefined =>
  /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : undefined;

const words = (value: string): string[] =>
  value.replaceAll(/<[^>]*>/g, " ").match(/\w+/g) ?? [];

export function readPollHints(
  body: ArrayBuffer,
  contentType: string | null,
): PollHints {
  const bytes = new Uint8Array(body, 0, Math.min(body.byteLength, headBytes));
  const text = decodeXml(bytes, contentType);
  if (!text.trimStart().startsWith("<"))
    return { intervalMs: 0, skipDays: new Set(), skipHours: new Set() };
  const head = text.replaceAll(commentOrCdata, "").split(firstItem, 1)[0] ?? "";

  const ttlMinutes = positiveInteger(elementText(head, "ttl")) ?? 0;
  const periodMs =
    updatePeriodMs[elementText(head, "updatePeriod").toLowerCase()] ?? 0;
  const updatesPerPeriod =
    positiveInteger(elementText(head, "updateFrequency")) ?? 1;

  return {
    intervalMs: Math.max(ttlMinutes * minuteMs, periodMs / updatesPerPeriod),
    skipDays: new Set(
      words(elementText(head, "skipDays"))
        .map((day) => weekdays.indexOf(day.toLowerCase()))
        .filter((day) => day !== -1),
    ),
    skipHours: new Set(
      words(elementText(head, "skipHours"))
        .map(Number)
        .filter((hour) => hour >= 0 && hour <= 24)
        .map((hour) => hour % 24),
    ),
  };
}
