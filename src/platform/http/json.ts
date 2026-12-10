import type { type } from "arktype";
import { errorResponse } from "#shared/contracts/responses.ts";

type Serialisable<T> = T extends string
  ? Date | T
  : T extends readonly unknown[]
    ? { [Index in keyof T]: Serialisable<T[Index]> }
    : T extends object
      ? {
          [Key in keyof T]:
            | Serialisable<T[Key]>
            | (object extends Pick<T, Key> ? undefined : never);
        }
      : T;

const okJsonInit: ResponseInit = {
  headers: { "content-type": "application/json;charset=utf-8" },
  status: 200,
};

export function json<Schema extends type.Any>(
  _schema: Schema,
  value: Serialisable<Schema["inferIn"]>,
  status = 200,
  headers?: HeadersInit,
) {
  if (status === 200 && headers === undefined) {
    return new Response(JSON.stringify(value), okJsonInit);
  }
  return Response.json(value, headers ? { headers, status } : { status });
}

export const invalidRequestMessage = "Invalid request.";

export function jsonError(
  error: string,
  status: number,
  headers?: HeadersInit,
) {
  return json(errorResponse, { error }, status, headers);
}
