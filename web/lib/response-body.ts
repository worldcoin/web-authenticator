import { abortable } from "./async";

export class InvalidResponseBodyError extends Error {}

/** Fetches without credentials, redirects, caching or a referrer, and rejects once `signal` aborts. */
export function fetchUncredentialed(url: string | URL, init: RequestInit, signal: AbortSignal): Promise<Response> {
  return abortable(fetch(url, {
    ...init,
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  }), signal);
}

export async function readJson(response: Response, signal: AbortSignal, limit: number, allowEmpty = false): Promise<unknown> {
  const bytes = await readBoundedBody(response, signal, limit);
  if (bytes.byteLength === 0 && allowEmpty) return {};
  if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new InvalidResponseBodyError("Expected a JSON response.");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new InvalidResponseBodyError("Malformed JSON response body.");
  }
}

export async function readBoundedBody(response: Response, signal: AbortSignal, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { value, done } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new InvalidResponseBodyError("Response body exceeded its size limit.");
      chunks.push(value);
    }
    complete = true;
  } finally {
    // Abandoned response cleanup must preserve the original error.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
