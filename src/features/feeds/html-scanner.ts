import {
  scannerSelectors,
  type ScannerPage,
} from "#shared/scanners/scanner-page.ts";
import { scanPage } from "#shared/scanners/scanner.ts";
import type { FeedData } from "#shared/scanners/feed-data-type.ts";

const scannerPageFromHtml = (address: string, html: string): ScannerPage => {
  const page: ScannerPage = {
    anchors: [],
    baseUrl: address,
    feedLinks: [],
    hasMicroformatEntries: false,
    rootName: "",
  };
  let activeAnchor: ScannerPage["anchors"][number] | undefined;
  let baseHref: string | undefined;
  let bitchuteMatches = 0;
  const rewriter = new HTMLRewriter();
  const first = (
    selector: string,
    attribute: string,
    store: (value: string) => void,
  ) => {
    let found = false;
    rewriter.on(selector, {
      element(element) {
        const value = element.getAttribute(attribute);
        if (found || value === null) return;
        found = true;
        store(value);
      },
    });
  };

  rewriter.on("*", {
    element(element) {
      if (page.rootName) return;
      page.rootName = element.tagName.toLowerCase();
      page.rootXmlns = element.getAttribute("xmlns") ?? undefined;
    },
  });
  first("base[href]", "href", (value) => {
    baseHref = value;
  });
  rewriter.on(scannerSelectors.feedLinks, {
    element(element) {
      page.feedLinks.push({
        href: element.getAttribute("href") ?? "",
        title: element.getAttribute("title") ?? undefined,
      });
    },
  });
  rewriter.on("a", {
    element(element) {
      activeAnchor = { href: element.getAttribute("href") ?? "", text: "" };
      page.anchors.push(activeAnchor);
    },
    text(text) {
      if (activeAnchor) activeAnchor.text += text.text;
    },
  });
  rewriter.on(scannerSelectors.bitchuteChannel, {
    element() {
      bitchuteMatches++;
      page.bitchuteChannelName ??= "";
    },
    text(text) {
      if (bitchuteMatches === 1) page.bitchuteChannelName += text.text;
    },
  });
  first(scannerSelectors.generator, "content", (value) => {
    page.generator = value;
  });
  rewriter.on(scannerSelectors.microformatEntries, {
    element() {
      page.hasMicroformatEntries = true;
    },
  });
  first(scannerSelectors.vimeoChannel, "href", (value) => {
    page.vimeoChannelHref = value;
  });
  first(scannerSelectors.youtubeChannel, "href", (value) => {
    page.youtubeChannelHref = value;
  });
  rewriter.transform(html);

  page.baseUrl = URL.parse(baseHref ?? "", address)?.href ?? address;
  return page;
};

export const scanHtml = (address: string, html: string): FeedData[] =>
  scanPage(address, scannerPageFromHtml(address, html));
