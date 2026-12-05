export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const isUnauthorizedError = (cause: unknown): cause is ApiError =>
  cause instanceof ApiError && cause.status === 401;

class InvalidResponseError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
  ) {
    super(message);
  }
}

const ownFailure = (cause: unknown) =>
  cause instanceof InvalidResponseError ||
  (cause instanceof ApiError && cause.status >= 500 && cause.status !== 504);

export const messageOf = (cause: unknown, fallback: string) => {
  if (ownFailure(cause))
    return "The FeedFathom server ran into a problem. Try again in a moment.";
  if (!(cause instanceof Error)) return fallback;
  const error: Error = cause;
  return error.message;
};

export function failureDetails(cause: unknown): {
  reason: string;
  status: number | undefined;
} {
  const status =
    cause instanceof ApiError || cause instanceof InvalidResponseError
      ? cause.status
      : undefined;
  if (!(cause instanceof Error)) return { reason: String(cause), status };
  const error: Error = cause;
  if (error instanceof ApiError && error.detail)
    return { reason: error.detail, status };
  if (!status && error.cause instanceof Error)
    return { reason: String(error.cause), status };
  return { reason: error.message, status };
}

export const invalidResponse = (
  path: string,
  message: string,
  status?: number,
): Error =>
  new InvalidResponseError(
    `Invalid response from /api${path}${status === undefined ? "" : ` (${status})`}: ${message}`,
    status,
  );

