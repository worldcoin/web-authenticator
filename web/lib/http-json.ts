import { abortable } from "./async";

export class InvalidJsonResponseError extends Error {}

export async function readJson(response: Response, signal: AbortSignal, limit: number, allowEmpty = false): Promise<unknown> {
  if (!response.body) {
    if (allowEmpty) return {};
    throw new InvalidJsonResponseError("Missing JSON response body.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { value, done } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new InvalidJsonResponseError("JSON response body exceeded its size limit.");
      chunks.push(value);
    }
    complete = true;
  } finally {
    // Abandoned response cleanup must preserve the original error.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (size === 0 && allowEmpty) return {};
  if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new InvalidJsonResponseError("Expected a JSON response.");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new InvalidJsonResponseError("Malformed JSON response body.");
  }
}
