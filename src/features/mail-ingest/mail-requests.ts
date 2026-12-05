import { type } from "arktype";
import {
  checked,
  type WorkerRequestHandler,
  type WorkerRequests,
} from "#platform/worker-requests.ts";
import {
  type EmailHandler,
  MailRejectedError,
  type TrustedMailEnvelope,
} from "#features/mail-ingest/email-handler.ts";

enum MailRequestName {
  Ingest = "INGEST_MAIL",
}

const ingestRequest = type({
  "+": "reject",
  from: "string",
  raw: "string",
  to: "string",
});
const ingestReply = type({ "+": "reject", stored: "true" }, "|", {
  "+": "reject",
  rejected: "string",
});

export class MailRequests {
  constructor(
    private readonly workerRequests: Pick<WorkerRequests, "request">,
  ) {}

  async ingest(base64Raw: string, envelope: TrustedMailEnvelope) {
    const reply = checked(
      ingestReply,
      await this.workerRequests.request(MailRequestName.Ingest, {
        from: envelope.from,
        raw: base64Raw,
        to: envelope.to,
      }),
      "mail ingest reply",
    );
    if ("rejected" in reply) throw new MailRejectedError(reply.rejected);
  }
}

export function createMailRequestHandlers(
  emailHandler: Pick<EmailHandler, "processEmail">,
): [string, WorkerRequestHandler][] {
  const ingest = async (data: unknown) => {
    const request: typeof ingestRequest.infer = checked(
      ingestRequest,
      data,
      "mail ingest request",
    );
    const { from, raw, to } = request;
    try {
      await emailHandler.processEmail(Buffer.from(raw, "base64"), {
        from,
        to,
      });
      return { stored: true };
    } catch (error: unknown) {
      if (error instanceof MailRejectedError)
        return { rejected: error.message };
      throw error;
    }
  };
  return [[MailRequestName.Ingest, ingest]];
}
