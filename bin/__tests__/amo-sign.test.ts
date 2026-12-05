import { expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FetchLike,
  pollAddonApproval,
  signAmoJwt,
  submitAddonVersion,
} from "../amo-sign.ts";

const credentials = {
  apiKey: "user:12345:678",
  apiSecret: "test-secret-key",
};

test("signAmoJwt produces a three-part HS256 JWT with issuer and expiry", async () => {
  const token = await signAmoJwt(credentials, 1_700_000_000_000);
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  const header = JSON.parse(
    Buffer.from(parts[0] ?? "", "base64url").toString("utf8"),
  ) as { alg: string; typ: string };
  const payload = JSON.parse(
    Buffer.from(parts[1] ?? "", "base64url").toString("utf8"),
  ) as { exp: number; iat: number; iss: string; jti: string };
  expect(header).toEqual({ alg: "HS256", typ: "JWT" });
  expect(payload.iss).toBe(credentials.apiKey);
  expect(payload.iat).toBe(1_700_000_000);
  expect(payload.exp).toBe(1_700_000_300);
  expect(payload.jti.length).toBeGreaterThan(0);
});

test("submitAddonVersion uploads, validates, submits, and downloads a signed XPI", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amo-sign-"));
  const zipPath = join(directory, "ff.zip");
  const outputPath = join(directory, "signed.xpi");
  await Bun.write(zipPath, "unsigned-zip-bytes");

  let validationChecks = 0;
  let approvalChecks = 0;
  const fetchImpl: FetchLike = async (input, init) => {
    const url = input.href;
    expect((init?.headers as Record<string, string>)["Authorization"]).toMatch(
      /^JWT /,
    );

    if (url.endsWith("/api/v5/addons/upload/") && init?.method === "POST") {
      return Response.json({
        processed: false,
        uuid: "upload-1",
        valid: false,
      });
    }
    if (url.endsWith("/api/v5/addons/upload/upload-1/")) {
      validationChecks += 1;
      return Response.json({
        processed: validationChecks >= 2,
        uuid: "upload-1",
        valid: validationChecks >= 2,
      });
    }
    if (
      url.endsWith("/api/v5/addons/addon/feedfathom%40smartrss/") &&
      init?.method === "PUT"
    ) {
      return Response.json({
        version: { edit_url: "https://addons.mozilla.org/edit/99", id: 99 },
      });
    }
    if (
      url.endsWith("/api/v5/addons/addon/feedfathom%40smartrss/versions/99/")
    ) {
      approvalChecks += 1;
      return Response.json({
        file:
          approvalChecks >= 2
            ? {
                status: "public",
                url: "https://addons.mozilla.org/downloads/file/99/signed.xpi",
              }
            : { status: "unreviewed" },
        id: 99,
      });
    }
    if (url === "https://addons.mozilla.org/downloads/file/99/signed.xpi") {
      return new Response("signed-xpi-bytes");
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await submitAddonVersion({
    addonId: "feedfathom@smartrss",
    approvalTimeoutMs: 60_000,
    credentials,
    fetchImpl,
    outputPath,
    pollIntervalMs: 1,
    sleep: async () => {},
    zipPath,
  });

  expect(result).toEqual({
    editUrl: "https://addons.mozilla.org/edit/99",
    status: "signed",
    versionId: 99,
  });
  expect(await readFile(outputPath, "utf8")).toBe("signed-xpi-bytes");
});

test("pollAddonApproval returns pending cleanly when AMO holds approval past timeout", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amo-sign-"));
  const outputPath = join(directory, "signed.xpi");
  let clock = 1_000;
  const fetchImpl: FetchLike = async () =>
    Response.json({
      edit_url: "https://addons.mozilla.org/edit/100",
      file: { status: "unreviewed" },
      id: 100,
    });

  const result = await pollAddonApproval({
    addonId: "feedfathom@smartrss",
    approvalTimeoutMs: 10_000,
    credentials,
    fetchImpl,
    now: () => clock,
    outputPath,
    pollIntervalMs: 5_000,
    sleep: async (ms) => {
      clock += ms;
    },
    versionId: 100,
  });

  expect(result).toEqual({
    editUrl: "https://addons.mozilla.org/edit/100",
    status: "pending",
    versionId: 100,
  });
});

test("pollAddonApproval fails loudly if AMO disables or rejects the version", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amo-sign-"));
  const fetchImpl: FetchLike = async () =>
    Response.json({
      file: { status: "disabled" },
      id: 101,
    });

  await expect(
    pollAddonApproval({
      addonId: "feedfathom@smartrss",
      approvalTimeoutMs: 5_000,
      credentials,
      fetchImpl,
      outputPath: join(directory, "signed.xpi"),
      pollIntervalMs: 1,
      sleep: async () => {},
      versionId: 101,
    }),
  ).rejects.toThrow("AMO rejected or disabled version 101");
});
