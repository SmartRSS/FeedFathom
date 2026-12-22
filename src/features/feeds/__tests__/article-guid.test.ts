import { expect, test } from "bun:test";
import { parseXmlFeed } from "#features/feeds/feed-document.ts";
import { mapFeedToArticles } from "#features/feeds/feed-mapper.ts";

const rss = (item: string) =>
  `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>T</title><item>${item}</item></channel></rss>`;
const atom = (entry: string) =>
  `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry>${entry}</entry></feed>`;

test.each([
  [
    "an RSS item without a title",
    "3n4yiqws80na8",
    rss(
      "<link>https://e.com/1</link><description><![CDATA[<p>Tom &amp; Jerry&#8217;s</p>]]></description>",
    ),
  ],
  [
    "an RSS item without a link",
    "14kpajgjep4ez",
    rss(
      "<title>x</title><description><![CDATA[<p>Tom &amp; Jerry</p>]]></description><content:encoded><![CDATA[<code>&lt;b&gt;</code>]]></content:encoded>",
    ),
  ],
  [
    "an item escaped twice",
    "224vgyjb6i1bn",
    rss(
      "<title>x</title><description>&amp;lt;p&amp;gt;A &amp;amp;amp; B&amp;lt;/p&amp;gt;</description>",
    ),
  ],
  [
    "a plain text item",
    "2zdt6xznmuuos",
    rss("<link>https://e.com/1</link><description>plain</description>"),
  ],
  [
    "an XHTML entry",
    "1ajzcgya6zaho",
    atom(
      '<title>x</title><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>a &amp; b &lt;i></p></div></content>',
    ),
  ],
  [
    "an Atom summary",
    "2ypiqzj1mwb0t",
    atom(
      '<link href="https://e.com/2"/><summary type="html">&lt;p&gt;a &amp;amp; b&lt;/p&gt;</summary>',
    ),
  ],
])("%s keeps the guid it was stored under", (_name, guid, xml) => {
  const [article] = mapFeedToArticles(
    parseXmlFeed(xml),
    "https://e.com/feed",
    {},
  );

  expect(article?.guid).toBe(guid);
});
