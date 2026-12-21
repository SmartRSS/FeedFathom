import { expect, spyOn, test } from "bun:test";
import type { WebSubStateService } from "#features/feeds/websub-state-service.ts";
import { WebSubSubscriber } from "#features/feeds/websub-subscriber.ts";
import { strictFake } from "#shared/__tests__/strict-fake.ts";

const lease = {
  callbackToken: "token",
  hubUrl: "https://hub.example/",
  id: 4,
  secret: "secret",
  topicUrl: "https://feed.example/feed.xml",
};

const renewable = (topicUrl: string) => ({ ...lease, topicUrl });

const subscriberWith = (hubStatus: number, publicOrigin?: URL) => {
  const failed: number[] = [];
  const lapsed: number[] = [];
  const posted: string[] = [];
  const subscriber = new WebSubSubscriber(
    strictFake<WebSubStateService>({
      claimWebSubSubscribeAttempt: async () => true,
      getWebSubSubscriptionsNeedingRenewal: async () => [lease],
      lapseWebSub: async (id) => {
        lapsed.push(id);
      },
      markWebSubFailed: async (id) => {
        failed.push(id);
      },
      recordWebSubDiscovery: async () => lease,
    }),
    {
      post: async (url, body) => {
        posted.push(`${url} ${body.get("hub.callback")}`);
        return { status: hubStatus };
      },
    },
    publicOrigin,
  );
  return { failed, lapsed, posted, subscriber };
};

test("a refused subscribe or renewal marks the subscription failed", async () => {
  using _ = spyOn(console, "error").mockImplementation(() => {});
  const { failed, lapsed, posted, subscriber } = subscriberWith(
    400,
    new URL("https://app.example"),
  );

  await subscriber.subscribe(lease.id, lease);
  await subscriber.renewDue();

  expect(posted).toEqual([
    "https://hub.example/ https://app.example/api/websub/callback/token",
    "https://hub.example/ https://app.example/api/websub/callback/token",
  ]);
  expect(failed).toEqual([lease.id, lease.id]);
  expect(lapsed).toEqual([]);
});

test("a hub that cannot answer now does not fail the subscription", async () => {
  using _ = spyOn(console, "error").mockImplementation(() => {});
  const { failed, lapsed, subscriber } = subscriberWith(
    503,
    new URL("https://app.example"),
  );

  await subscriber.subscribe(lease.id, lease);
  await subscriber.renewDue();

  expect(failed).toEqual([]);
  expect(lapsed).toEqual([lease.id, lease.id]);
});

test("renewals ask one hub for one subscription at a time", async () => {
  let open = 0;
  let mostOpen = 0;
  const renewed: string[] = [];
  const subscriber = new WebSubSubscriber(
    strictFake<WebSubStateService>({
      getWebSubSubscriptionsNeedingRenewal: async () =>
        ["a", "b", "c"].map((topicUrl) => renewable(topicUrl)),
    }),
    {
      post: async (_url, body) => {
        mostOpen = Math.max(mostOpen, ++open);
        await Bun.sleep(1);
        open--;
        renewed.push(body.get("hub.topic") ?? "");
        return { status: 202 };
      },
    },
    new URL("https://app.example"),
  );

  await subscriber.renewDue();

  expect(renewed).toEqual(["a", "b", "c"]);
  expect(mostOpen).toBe(1);
});

test("an accepted request leaves the subscription to the hub's verification", async () => {
  const { failed, subscriber } = subscriberWith(
    202,
    new URL("https://app.example"),
  );
  await subscriber.subscribe(lease.id, lease);
  await subscriber.renewDue();
  expect(failed).toEqual([]);
});

test("without a public origin nothing is asked of any hub", async () => {
  const { posted, subscriber } = subscriberWith(202);
  expect(subscriber.wants("none")).toBe(false);
  await subscriber.subscribe(lease.id, lease);
  await subscriber.renewDue();
  expect(posted).toEqual([]);
});
