import { type, type ArkError } from "arktype";
import { ApiError, invalidResponse } from "./api-errors.ts";
import { errorResponse, sessionResponse } from "#shared/contracts/responses.ts";
import { accountHeader } from "#shared/contracts/headers.ts";

export {
  ApiError,
  failureDetails,
  isUnauthorizedError,
  messageOf,
} from "./api-errors.ts";

const isCancellation = (
  cause: unknown,
  signal: AbortSignal | null | undefined,
) =>
  signal?.aborted === true &&
  (cause === signal.reason ||
    (cause instanceof DOMException && cause.name === "AbortError"));

async function responseJson(
  path: string,
  response: Response,
  signal: AbortSignal | null | undefined,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (cause) {
    if (isCancellation(cause, signal)) throw cause;
    throw invalidResponse(path, "expected JSON", response.status);
  }
}

const unreachable = (cause: unknown): Error =>
  new Error("FeedFathom can't reach its server. Check your connection.", {
    cause,
  });

const raceGetAfterMs = 1000;

function raceGet(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const controllers: AbortController[] = [];
    let pending = 0;
    const send = () => {
      const controller = new AbortController();
      controllers.push(controller);
      pending++;
      const signal = init.signal
        ? AbortSignal.any([init.signal, controller.signal])
        : controller.signal;
      fetch(url, { ...init, signal }).then(
        (response) => {
          clearTimeout(timer);
          for (const other of controllers)
            if (other !== controller) other.abort();
          resolve(response);
        },
        (cause: unknown) => {
          if (--pending > 0) return;
          clearTimeout(timer);
          reject(cause);
        },
      );
    };
    const timer = setTimeout(send, raceGetAfterMs);
    send();
  });
}

type ApiInit<R extends type.Any> = Omit<RequestInit, "body"> & {
  onResponse?: (response: Response) => void;
  raceWhenStalled?: false;
} & (
    | { body?: BodyInit; json?: never; request?: never }
    | { json: R["inferIn"]; request: R }
  );

const sessionPath = "/session";
let signedInAccount: string | undefined;

function requestInit<R extends type.Any>(
  path: string,
  init: ApiInit<R>,
): RequestInit {
  const {
    json,
    onResponse: _onResponse,
    raceWhenStalled: _race,
    request: _request,
    ...rest
  } = init;
  const account = path === sessionPath ? undefined : signedInAccount;
  if (json === undefined && account === undefined) return rest;
  const headers = new Headers(rest.headers);
  if (account !== undefined) headers.set(accountHeader, account);
  if (json === undefined) return { ...rest, headers };
  headers.set("Content-Type", "application/json");
  return { ...rest, body: JSON.stringify(json), headers };
}

export async function api<T extends type.Any, R extends type.Any = never>(
  path: string,
  schema: T,
  init: ApiInit<R> = {},
): Promise<T["infer"]> {
  const sent = requestInit(path, init);
  let response: Response;
  try {
    response =
      (init.method ?? "GET") === "GET" && init.raceWhenStalled !== false
        ? await raceGet(`/api${path}`, sent)
        : await fetch(`/api${path}`, sent);
  } catch (cause) {
    if (isCancellation(cause, init.signal)) throw cause;
    throw unreachable(cause);
  }
  const payload = await responseJson(path, response, init.signal);

  if (!response.ok) {
    const failure = errorResponse(payload);
    if (!(failure instanceof type.errors))
      throw new ApiError(
        failure.error ||
          response.statusText ||
          `Request failed (${response.status})`,
        response.status,
        failure.detail,
      );
    throw invalidResponse(path, "malformed error payload", response.status);
  }

  const validate: (data: unknown) => T["infer"] | type.errors = schema;
  const out = validate(payload);
  if (out instanceof type.errors) {
    const issue: ArkError | undefined = out.issues[0];
    throw invalidResponse(
      path,
      issue ? `/${issue.path.join("/")} ${issue.message}` : "schema mismatch",
      response.status,
    );
  }
  init.onResponse?.(response);
  return out;
}

export async function requestSession(): Promise<typeof sessionResponse.infer> {
  const session = await api(sessionPath, sessionResponse);
  signedInAccount = session.user ? String(session.user.id) : undefined;
  return session;
}

export function forgetAccount(): void {
  signedInAccount = undefined;
}
