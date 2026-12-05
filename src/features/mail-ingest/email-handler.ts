import type { Buffer } from "node:buffer";
import type { ParsedMail } from "mailparser";
import { type } from "arktype";
import { newsletterArticlePath } from "#shared/util/safe-url.ts";
import type { SourcesDataService } from "#features/feeds/source-data-service.ts";
import type { ArticleImporter } from "#features/feeds/article-import.ts";
import type { FeedArticle } from "#features/feeds/feed-mapper.ts";

const parsedMail = type({
  "date?": "Date | undefined",
  html: "string | false",
  "subject?": "string | undefined",
  "textAsHtml?": "string | undefined",
});

export type TrustedMailEnvelope = {
  from: string;
  to: string;
};

export class MailRejectedError extends Error {
  override name = "MailRejectedError";
}

const sha256 = (value: Buffer | string): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");

const parseWithMailparser = async (raw: Buffer): Promise<ParsedMail> => {
  const { simpleParser } = await import("mailparser");
  return simpleParser(raw);
};

const emailGuid = (
  email: ParsedMail,
  raw: Buffer,
  sourceId: number,
): string => {
  const messageId = email.messageId
    ?.trim()
    .replace(/^<|>$/g, "")
    .trim()
    .toLowerCase();
  return messageId
    ? `email:${sourceId}:message-id:${sha256(messageId)}`
    : `email:${sourceId}:raw:${sha256(raw)}`;
};

export class EmailHandler {
  constructor(
    private readonly sourcesDataService: Pick<
      SourcesDataService,
      "findMailRecipient"
    >,
    private readonly articleImporter: Pick<ArticleImporter, "recordFetch">,
    private readonly parse: (
      raw: Buffer,
    ) => Promise<ParsedMail> = parseWithMailparser,
  ) {}

  public async processEmail(
    raw: Buffer,
    envelope: TrustedMailEnvelope,
  ): Promise<void> {
    const email = await this.parse(raw);
    if (!parsedMail.allows(email)) {
      throw new Error("Mail parser returned an invalid message projection");
    }
    const source = await this.sourcesDataService.findMailRecipient(envelope.to);
    if (!source) throw new MailRejectedError("No recipients known");

    const article = this.createArticleFromEmail(
      email,
      emailGuid(email, raw, source.id),
      envelope.from,
    );
    await this.articleImporter.recordFetch(source.id, [article], {
      alwaysRecount: true,
      cached: false,
      trigger: "email",
    });
  }

  private createArticleFromEmail(
    email: Pick<ParsedMail, "date" | "html" | "subject" | "textAsHtml">,
    guid: string,
    senderAddress: string,
  ): FeedArticle {
    const date = email.date ?? new Date();
    return {
      author: senderAddress,
      content:
        typeof email.html === "string"
          ? email.html
          : (email.textAsHtml ?? "No content."),
      enclosures: [],
      guid,
      publishedAt: date,
      title: email.subject ?? "Untitled",
      updatedAt: date,
      url: newsletterArticlePath(guid),
    };
  }
}
