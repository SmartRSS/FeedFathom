import { type } from "arktype";
import { expect, test } from "bun:test";
import {
  jsonDate,
  normalizedEmailAddress,
  normalizedSubscriptionTarget,
  plainText,
  webUrl,
} from "#shared/validation/arktype-policy.ts";

test("checks URL and email policies", () => {
  expect(webUrl.allows("https://feed.example/rss")).toBe(true);
  expect(webUrl.allows("javascript:alert(1)")).toBe(false);
  expect(webUrl.allows("https://user:pw@feed.example/")).toBe(false);
  expect(normalizedEmailAddress.allows("reader@example.com")).toBe(true);
  expect(normalizedEmailAddress.allows("reader@localhost")).toBe(false);
  expect(normalizedEmailAddress.assert(" Reader@Example.com ")).toBe(
    "reader@example.com",
  );
});

test("plain text allows markup, Unicode and text whitespace", () => {
  expect(plainText.allows("")).toBe(true);
  expect(plainText.allows('<p>Café 世界 😀</p>\t\r\n{"key": "value"}')).toBe(
    true,
  );
});

test.each([0, 8, 11, 12, 14, 31, 127, 159])(
  "plain text refuses the control character %i",
  (code) => {
    expect(plainText.allows(`before${String.fromCodePoint(code)}after`)).toBe(
      false,
    );
  },
);

const addressOfLength = (length: number) =>
  `${"a".repeat(length - "@example.com".length)}@example.com`;

test("caps a normalized email address at the RFC 5321 254 characters", () => {
  expect(normalizedEmailAddress.allows(addressOfLength(254))).toBe(true);
  expect(normalizedEmailAddress.allows(` ${addressOfLength(254)} `)).toBe(true);
  expect(normalizedEmailAddress.allows(addressOfLength(255))).toBe(false);
});

test.each([
  ["2026-07-29T12:34:56.789Z", true],
  ["not a date", false],
  ["2026-02-30T12:34:56.789Z", false],
  ["2026-07-29T12:34:56Z", false],
  ["2026-07-29T14:34:56.789+02:00", false],
  ["2026-07-29", false],
])("canonical JSON date check on %s returns %p", (value, accepted) => {
  expect(jsonDate.allows(value)).toBe(accepted);
});

test("decodes validated subscription targets into a discriminator", () => {
  expect(normalizedSubscriptionTarget(" newsletter@example.com ")).toEqual({
    kind: "email",
    value: "newsletter@example.com",
  });
  expect(normalizedSubscriptionTarget(" https://feed.example/rss ")).toEqual({
    kind: "feed",
    value: "https://feed.example/rss",
  });
  expect(
    normalizedSubscriptionTarget("not a subscription target"),
  ).toBeInstanceOf(type.errors);
});
