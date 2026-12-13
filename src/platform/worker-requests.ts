import type { Job, QueueEvents } from "bullmq";
import { type } from "arktype";
import { HttpDeferredError } from "#platform/http/http-deferred-error.ts";
import {
  HttpDeadlineError,
  RequestDeadline,
} from "#platform/http/request-deadline.ts";

export const workerRequestQueueName = "requests";
export const workerRequestCancelChannel = "requests:cancel";
export const workerRequestTimeoutMs = 60_000;
export const workerRequestEventsMaxLength = 500;
export const workerRequestEventsOptions = { lastEventId: "0-0" };
const listenerGraceMs = 1_000;

export const workerRequestJobOptions = {
  removeOnComplete: { age: 60 },
  removeOnFail: { age: 60 },
} as const;

const workerReply = type({ "+": "reject", value: "unknown" })
  .or({ "+": "reject", deferredUntil: "number" })
  .or({ "+": "reject", deadlineMs: "number" })
  .or({ "+": "reject", failed: "true" });
export type WorkerReply = typeof workerReply.infer;

export type WorkerRequestHandler = (
  data: unknown,
  signal?: AbortSignal,
) => Promise<unknown>;
export type WorkerRequestHandlers = ReadonlyMap<string, WorkerRequestHandler>;

export type WorkerRequestQueue = {
  add(
    name: string,
    data: object,
    options: typeof workerRequestJobOptions,
  ): Promise<Pick<Job, "id" | "remove" | "waitUntilFinished">>;
};

export type WorkerRequestCancels = {
  publish(channel: string, jobId: string): Promise<unknown>;
};

export function checked<T>(
  schema: { allows(value: unknown): value is T },
  value: unknown,
  what: string,
): T {
  if (!schema.allows(value)) throw new Error(`Invalid ${what}`);
  return value;
}

function unwrap(name: string, reply: unknown): unknown {
  const checkedReply = checked(workerReply, reply, `${name} reply`);
  if ("value" in checkedReply) return checkedReply.value;
  if ("deferredUntil" in checkedReply)
    throw new HttpDeferredError(checkedReply.deferredUntil);
  if ("deadlineMs" in checkedReply)
    throw new HttpDeadlineError(checkedReply.deadlineMs);
  throw new Error(`Worker request ${name} failed`);
}

type WorkerRequestCancelSubscriber = {
  on(
    event: "message",
    listener: (channel: string, jobId: string) => void,
  ): unknown;
  subscribe(channel: string): Promise<unknown>;
};

export async function listenForWorkerRequestCancels(
  subscriber: WorkerRequestCancelSubscriber,
  cancel: (jobId: string) => void,
): Promise<void> {
  subscriber.on("message", (channel, jobId) => {
    if (channel === workerRequestCancelChannel) cancel(jobId);
  });
  await subscriber.subscribe(workerRequestCancelChannel);
}

export class WorkerRequests {
  constructor(
    private readonly queue: WorkerRequestQueue,
    private readonly events: () => QueueEvents,
    private readonly cancels: WorkerRequestCancels,
    private readonly timeoutMs = workerRequestTimeoutMs,
  ) {}

  async request(
    name: string,
    data: object,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const deadline = new RequestDeadline(this.timeoutMs, signal);
    const adding = this.queue.add(name, data, workerRequestJobOptions);
    try {
      const job = await deadline.run(adding);
      const reply: unknown = await deadline.run(
        job.waitUntilFinished(this.events(), this.timeoutMs + listenerGraceMs),
      );
      return unwrap(name, reply);
    } catch (error) {
      if (signal?.aborted) this.cancel(adding);
      throw error;
    } finally {
      deadline.dispose();
    }
  }

  private cancel(adding: ReturnType<WorkerRequestQueue["add"]>) {
    void adding.then(
      (job) => {
        const jobId = job.id;
        if (jobId === undefined) return;
        job.remove().catch(() => undefined);
        this.cancels
          .publish(workerRequestCancelChannel, jobId)
          .catch((error: unknown) => {
            console.error(`Cancelling worker request ${jobId} failed:`, error);
          });
      },
      () => undefined,
    );
  }
}

export async function answerWorkerRequest(
  job: { data: unknown; name: string; timestamp: number },
  handlers: WorkerRequestHandlers,
  signal?: AbortSignal,
): Promise<WorkerReply> {
  try {
    if (Date.now() - job.timestamp > workerRequestTimeoutMs)
      throw new Error(`Worker request ${job.name} expired before it ran`);
    const handler = handlers.get(job.name);
    if (!handler) throw new Error(`Unknown worker request ${job.name}`);
    return { value: await handler(job.data, signal) };
  } catch (error: unknown) {
    if (signal?.aborted) return { failed: true };
    if (error instanceof HttpDeferredError)
      return { deferredUntil: error.retryAt };
    if (error instanceof HttpDeadlineError)
      return { deadlineMs: error.milliseconds };
    try {
      console.error(`Error answering ${job.name} request:`, error);
    } catch {}
    return { failed: true };
  }
}
