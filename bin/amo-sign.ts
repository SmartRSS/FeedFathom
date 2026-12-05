import { parseArgs } from "node:util";

const DEFAULT_AMO_BASE_URL = "https://addons.mozilla.org/api/v5/";
const DEFAULT_VALIDATION_TIMEOUT_MS = 300_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 360_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

export type AmoCredentials = {
  apiKey: string;
  apiSecret: string;
};

export type FetchLike = (input: URL, init?: RequestInit) => Promise<Response>;

export type AmoClientOptions = {
  baseUrl?: string | undefined;
  credentials: AmoCredentials;
  fetchImpl?: FetchLike | undefined;
  now?: (() => number) | undefined;
  pollIntervalMs?: number | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
};

export type ApprovalResult = {
  editUrl?: string;
  status: "pending" | "signed";
  versionId: number;
};

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export async function signAmoJwt(
  credentials: AmoCredentials,
  nowMs = Date.now(),
): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  const header = base64Url(
    new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })),
  );
  const payload = base64Url(
    new TextEncoder().encode(
      JSON.stringify({
        exp: iat + 300,
        iat,
        iss: credentials.apiKey,
        jti: crypto.randomUUID(),
      }),
    ),
  );
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(credentials.apiSecret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

function amoApiUrl(baseUrl: string, path: string): URL {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path, new URL("addons/", normalized));
}

async function amoFetch(
  options: AmoClientOptions,
  url: URL,
  init: { body?: BodyInit | undefined; method?: string } = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const jwt = await signAmoJwt(options.credentials, now());
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `JWT ${jwt}`,
  };
  if (typeof init.body === "string") {
    headers["Content-Type"] = "application/json";
  }
  const requestInit: RequestInit = {
    headers,
    method: init.method ?? "GET",
  };
  if (init.body !== undefined) {
    requestInit.body = init.body;
  }
  return fetchImpl(url, requestInit);
}

async function amoFetchJson<T>(
  options: AmoClientOptions,
  url: URL,
  init: { body?: BodyInit | undefined; method?: string } = {},
  context = "AMO request failed",
): Promise<T> {
  const response = await amoFetch(options, url, init);
  if (response.status >= 500 || response.status < 200) {
    throw new Error(`${context}: HTTP ${response.status}`);
  }
  const data = (await response.json()) as T;
  if (!response.ok) {
    throw new Error(
      `${context}: HTTP ${response.status}\n${JSON.stringify(data, null, 2)}`,
    );
  }
  return data;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type UploadResponse = {
  processed: boolean;
  uuid: string;
  valid: boolean;
  validation?: unknown;
};

type VersionCreateResponse = {
  version: {
    edit_url?: string;
    id: number;
  };
};

type VersionDetailResponse = {
  edit_url?: string;
  file?: {
    status?: string;
    url?: string;
  };
  id: number;
};

export async function pollAddonApproval(
  options: AmoClientOptions & {
    addonId: string;
    approvalTimeoutMs?: number | undefined;
    editUrl?: string | undefined;
    outputPath: string;
    versionId: number;
  },
): Promise<ApprovalResult> {
  const baseUrl = options.baseUrl ?? DEFAULT_AMO_BASE_URL;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  const detailUrl = amoApiUrl(
    baseUrl,
    `addon/${encodeURIComponent(options.addonId)}/versions/${options.versionId}/`,
  );

  let editUrl = options.editUrl;
  while (true) {
    const detail = await amoFetchJson<VersionDetailResponse>(
      options,
      detailUrl,
      { method: "GET" },
      "Checking AMO version approval failed",
    );
    editUrl ??= detail.edit_url;
    const fileStatus = detail.file?.status;
    if (fileStatus === "public" && detail.file?.url) {
      const downloadResponse = await amoFetch(
        options,
        new URL(detail.file.url),
      );
      if (!downloadResponse.ok) {
        throw new Error(
          `Downloading signed XPI failed: HTTP ${downloadResponse.status}`,
        );
      }
      await Bun.write(options.outputPath, await downloadResponse.arrayBuffer());
      return {
        ...(editUrl ? { editUrl } : {}),
        status: "signed",
        versionId: options.versionId,
      };
    }
    if (fileStatus === "disabled") {
      throw new Error(
        `AMO rejected or disabled version ${options.versionId}${editUrl ? ` (${editUrl})` : ""}`,
      );
    }
    if (now() >= deadline) {
      return {
        ...(editUrl ? { editUrl } : {}),
        status: "pending",
        versionId: options.versionId,
      };
    }
    await sleep(pollIntervalMs);
  }
}

export async function submitAddonVersion(
  options: AmoClientOptions & {
    addonId: string;
    approvalTimeoutMs?: number | undefined;
    outputPath: string;
    validationTimeoutMs?: number | undefined;
    zipPath: string;
  },
): Promise<ApprovalResult> {
  const baseUrl = options.baseUrl ?? DEFAULT_AMO_BASE_URL;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const validationTimeoutMs =
    options.validationTimeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS;

  const zipBytes = await Bun.file(options.zipPath).arrayBuffer();
  const formData = new FormData();
  formData.set("channel", "unlisted");
  formData.set("upload", new File([zipBytes], "feedfathom_ff.zip"));

  const upload = await amoFetchJson<UploadResponse>(
    options,
    amoApiUrl(baseUrl, "upload/"),
    { body: formData, method: "POST" },
    "Uploading extension to AMO failed",
  );

  const validationUrl = amoApiUrl(baseUrl, `upload/${upload.uuid}/`);
  const validationDeadline = now() + validationTimeoutMs;
  let validated = upload;
  while (!validated.processed) {
    if (now() >= validationDeadline) {
      throw new Error("Timed out waiting for AMO validation");
    }
    await sleep(pollIntervalMs);
    validated = await amoFetchJson<UploadResponse>(
      options,
      validationUrl,
      { method: "GET" },
      "Checking AMO validation failed",
    );
  }
  if (!validated.valid) {
    throw new Error(
      `AMO validation failed:\n${JSON.stringify(validated.validation, null, 2)}`,
    );
  }

  const created = await amoFetchJson<VersionCreateResponse>(
    options,
    amoApiUrl(baseUrl, `addon/${encodeURIComponent(options.addonId)}/`),
    {
      body: JSON.stringify({ version: { upload: validated.uuid } }),
      method: "PUT",
    },
    "Submitting extension version to AMO failed",
  );

  return pollAddonApproval({
    ...options,
    editUrl: created.version.edit_url,
    versionId: created.version.id,
  });
}

if (import.meta.main) {
  const [command, ...rest] = Bun.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      "addon-id": { type: "string" },
      "approval-timeout-ms": { type: "string" },
      "base-url": { type: "string" },
      output: { type: "string" },
      "result-file": { type: "string" },
      "version-id": { type: "string" },
      zip: { type: "string" },
    },
  });

  const apiKey = process.env["AMO_JWT_ISSUER"];
  const apiSecret = process.env["AMO_JWT_SECRET"];
  if (!apiKey || !apiSecret) {
    throw new Error("AMO_JWT_ISSUER and AMO_JWT_SECRET are required");
  }
  const addonId = values["addon-id"];
  const outputPath = values.output;
  if (!addonId || !outputPath) {
    throw new Error("--addon-id and --output are required");
  }

  const approvalTimeoutMs = values["approval-timeout-ms"]
    ? Number(values["approval-timeout-ms"])
    : DEFAULT_APPROVAL_TIMEOUT_MS;
  const baseUrl = values["base-url"] ?? DEFAULT_AMO_BASE_URL;

  let result: ApprovalResult;
  if (command === "submit") {
    if (!values.zip) throw new Error("--zip is required for submit");
    result = await submitAddonVersion({
      addonId,
      approvalTimeoutMs,
      baseUrl,
      credentials: { apiKey, apiSecret },
      outputPath,
      zipPath: values.zip,
    });
  } else if (command === "poll") {
    if (!values["version-id"]) {
      throw new Error("--version-id is required for poll");
    }
    result = await pollAddonApproval({
      addonId,
      approvalTimeoutMs,
      baseUrl,
      credentials: { apiKey, apiSecret },
      outputPath,
      versionId: Number(values["version-id"]),
    });
  } else {
    throw new Error("Usage: amo-sign.ts <submit|poll> ...");
  }

  const serialized = `${JSON.stringify(result)}\n`;
  if (values["result-file"]) {
    await Bun.write(values["result-file"], serialized);
  }
  process.stdout.write(serialized);
}
