import type { HttpClient } from "#platform/http/http-client.ts";
import type { RedirectMap } from "#features/feeds/redirect-map.ts";
import type { SourceEnqueuer } from "#features/feeds/source-enqueue.ts";
import { type } from "arktype";
import { checked } from "#platform/worker-requests.ts";
import type { WorkerJobHandler, WorkerJobs } from "#platform/worker-jobs.ts";
import { pollFloorMs } from "#features/feeds/source-schedule-policy.ts";

enum SourceJobName {
  Refresh = "REFRESH_SOURCES",
  RequestWebSubDiscovery = "REQUEST_WEBSUB_DISCOVERY",
  WebSubPush = "WEBSUB_PUSH",
}

const pushedBodyFreshMs = pollFloorMs;

const sourceId = type("number.integer >= 1");

const refreshJob = type({
  "+": "reject",
  ids: sourceId.array(),
  "skipCache?": "boolean",
});
const discoveryJob = type({ "+": "reject", id: sourceId });
const pushJob = type({
  "+": "reject",
  body: "string",
  headers: type(["string", "string"]).array(),
  id: sourceId,
  url: "string",
});

export class SourceJobs {
  constructor(private readonly workerJobs: Pick<WorkerJobs, "add">) {}

  async refresh(ids: readonly number[]) {
    if (!ids.length) return;
    await this.workerJobs.add(SourceJobName.Refresh, { ids });
  }

  async fetchSubscribed(ids: readonly number[]) {
    if (!ids.length) return;
    await this.workerJobs.add(SourceJobName.Refresh, { ids, skipCache: false });
  }

  async discoverWebSub(id: number) {
    await this.workerJobs.add(SourceJobName.RequestWebSubDiscovery, { id });
  }

  async push(
    source: { id: number; url: string },
    body: Buffer,
    headers: Headers,
  ) {
    await this.workerJobs.add(SourceJobName.WebSubPush, {
      body: body.toString("base64"),
      headers: [...headers],
      id: source.id,
      url: source.url,
    });
  }
}

export type SourceJobHandlerServices = {
  httpClient: Pick<HttpClient, "seedCache">;
  redirectMap: Pick<RedirectMap, "resolveUrl">;
  sourceEnqueuer: Pick<
    SourceEnqueuer,
    "enqueueSource" | "enqueueWebSubDiscovery"
  >;
};

export function createSourceJobHandlers({
  httpClient,
  redirectMap,
  sourceEnqueuer,
}: SourceJobHandlerServices): [string, WorkerJobHandler][] {
  const refresh = async (data: unknown) => {
    const { ids, skipCache } = checked(refreshJob, data, "refresh job");
    await Promise.all(
      ids.map((id) =>
        sourceEnqueuer.enqueueSource({ id }, "manual", skipCache),
      ),
    );
  };

  const requestWebSubDiscovery = async (data: unknown) => {
    const { id } = checked(discoveryJob, data, "discovery job");
    await sourceEnqueuer.enqueueWebSubDiscovery(id);
  };

  const push = async (data: unknown) => {
    const { body, headers, id, url } = checked(
      pushJob,
      data,
      "WebSub push job",
    );
    const pushed = Buffer.from(body, "base64");
    let seeded = false;
    if (pushed.byteLength > 0) {
      try {
        await httpClient.seedCache(
          await redirectMap.resolveUrl(url),
          pushed,
          new Headers(headers),
          pushedBodyFreshMs,
        );
        seeded = true;
      } catch (error) {
        console.error(`WebSub push seed failed for ${url}:`, error);
      }
    }
    await sourceEnqueuer.enqueueSource({ id }, "websub-push", !seeded);
  };

  return [
    [SourceJobName.Refresh, refresh],
    [SourceJobName.RequestWebSubDiscovery, requestWebSubDiscovery],
    [SourceJobName.WebSubPush, push],
  ];
}
