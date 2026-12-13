import { describe, expect, test } from "bun:test";
import { openRssSuggestion } from "#shared/scanners/scanner.ts";
import {
  webSubProbeCandidates,
  websiteValidationMessage,
  withScheme,
} from "../discovery-behavior.ts";

describe("withScheme", () => {
  test("prefixes a bare host", () => {
    expect(withScheme("example.com")).toBe("https://example.com");
  });

  test("leaves an existing scheme alone", () => {
    expect(withScheme("http://example.com")).toBe("http://example.com");
    expect(withScheme("HTTPS://example.com")).toBe("HTTPS://example.com");
    expect(withScheme("feed+json://example.com")).toBe(
      "feed+json://example.com",
    );
  });

  test("leaves a mail address alone", () => {
    expect(withScheme("me@example.com")).toBe("me@example.com");
  });

  test("prefixes a host whose path has an @ in it", () => {
    expect(withScheme("medium.com/@writer/feed")).toBe(
      "https://medium.com/@writer/feed",
    );
  });

  test("trims, and leaves an empty value empty", () => {
    expect(withScheme("  example.com  ")).toBe("https://example.com");
    expect(withScheme("   ")).toBe("");
  });
});

describe("websiteValidationMessage", () => {
  test("accepts http and https", () => {
    expect(websiteValidationMessage("example.com")).toBe("");
    expect(websiteValidationMessage("http://example.com")).toBe("");
  });

  test("rejects a scheme that is not http(s)", () => {
    expect(websiteValidationMessage("ftp://example.com")).not.toBe("");
    expect(websiteValidationMessage("javascript:alert(1)")).not.toBe("");
    expect(websiteValidationMessage("data:text/html,x")).not.toBe("");
  });

  test("rejects a value that is not a URL at all", () => {
    expect(websiteValidationMessage("")).not.toBe("");
    expect(websiteValidationMessage("http://")).not.toBe("");
  });
});

const feed = (url: string, websub = false) => ({ title: url, url, websub });

describe("webSubProbeCandidates", () => {
  test("skips a feed find already knows pushes over WebSub", () => {
    expect(
      webSubProbeCandidates([
        feed("https://site.example/pushed.xml", true),
        feed("https://site.example/feed.xml"),
      ]),
    ).toEqual([feed("https://site.example/feed.xml")]);
  });

  test("skips the OpenRSS suggestion and a candidate that is not a web URL", () => {
    expect(
      webSubProbeCandidates([
        { ...openRssSuggestion("https://site.example/"), websub: false },
        feed("mailto:news@site.example"),
        feed("https://site.example/feed.xml"),
      ]),
    ).toEqual([feed("https://site.example/feed.xml")]);
  });

  test("probes at most five feeds, in the order find gave them", () => {
    const found = Array.from({ length: 7 }, (_, index) =>
      feed(`https://site.example/${index}.xml`),
    );

    expect(webSubProbeCandidates(found)).toEqual(found.slice(0, 5));
  });
});
