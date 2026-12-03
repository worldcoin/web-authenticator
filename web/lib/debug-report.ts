import { z } from "zod";
import type { DebugReportUploadConfig } from "../../config/environment";
import { SelfieCheckDebugReportSchema, type SelfieCheckDebugReport } from "./selfie-check-debug-report-schema";
import { abortable } from "./async";
import { readBounded } from "./bridge";
import { FACE_ISSUER_SCHEMA_ID } from "./telemetry-seeds";

/** The presign route's limit on a report body. */
const MAX_DEBUG_REPORT_BYTES = 256 * 1024;
const PRESIGN_PATH = "/api/v1/data/debug-reports";
/** Bounds each request, the presign and the PUT; the backend's presign deadline is the same. */
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * Browsers refuse a `keepalive` request once the page's in-flight keepalive bodies would pass
 * 64 KiB, so a larger body is sent without it. Keepalive only keeps a request that already started:
 * a report filed as the page unloads is best-effort, because the PUT needs the presign response.
 */
const KEEPALIVE_BUDGET_BYTES = 64 * 1024;

// The backend returns the signed headers as Go's http.Header: each name maps to its values.
const PresignSchema = z.object({ url: z.string(), headers: z.record(z.string(), z.array(z.string()).min(1)) });

/**
 * Uploads one report under its `metadata.debugReportId`. The backend presigns a create-only PUT
 * for exactly these bytes, so the PUT cannot overwrite a report or upload different content.
 * `granted` is checked synchronously before each request, so consent withdrawn in another tab
 * stops the upload even before this tab aborts `signal`. Failures are logged by stage and status
 * only; they never reach the caller.
 */
export async function uploadDebugReport(
  report: SelfieCheckDebugReport, config: DebugReportUploadConfig, signal: AbortSignal, granted: () => boolean,
): Promise<void> {
  let stage: "prepare" | "presign" | "upload" = "prepare";
  let status: number | undefined;
  try {
    signal.throwIfAborted();
    const parsed = SelfieCheckDebugReportSchema.parse(report);
    const bytes = new TextEncoder().encode(JSON.stringify(parsed));
    if (bytes.length > MAX_DEBUG_REPORT_BYTES) throw new Error("Debug report too large");
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    signal.throwIfAborted();
    stage = "presign";
    const presignUrl = new URL(PRESIGN_PATH, httpsOrigin(config.apiOrigin));
    const presignBody = new TextEncoder().encode(JSON.stringify({
      debugReportId: parsed.metadata.debugReportId,
      issuerSchemaId: FACE_ISSUER_SCHEMA_ID,
      sessionId: parsed.sessionId,
      sha256,
      contentLength: bytes.length,
    }));
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    if (!granted()) return;
    const response = await fetch(presignUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      keepalive: presignBody.length <= KEEPALIVE_BUDGET_BYTES,
      signal: deadline,
      body: presignBody,
    });
    if (!response.ok) {
      status = response.status;
      await response.body?.cancel();
      throw new Error("Presign request failed");
    }
    const { url, headers } = parsePresign(
      JSON.parse(await abortable(readBounded(response, 16 * 1024), deadline)), httpsOrigin(config.uploadOrigin), bytes.length,
    );
    stage = "upload";
    signal.throwIfAborted();
    const uploadDeadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    if (!granted()) return;
    const result = await fetch(url, {
      method: "PUT", headers, body: bytes, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      keepalive: bytes.length <= KEEPALIVE_BUDGET_BYTES, signal: uploadDeadline,
    });
    await result.body?.cancel();
    if (!result.ok) {
      status = result.status;
      throw new Error("Debug report upload failed");
    }
  } catch (error) {
    if (signal.aborted) return;
    // eslint-disable-next-line no-console -- Presigned URLs and report contents stay out of logs.
    console.warn("selfie_check_debug_upload_failed", { stage, status, reason: error instanceof Error ? error.name : "unknown" });
  }
}

function httpsOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Invalid debug report origin");
  }
  return url.origin;
}

function parsePresign(value: unknown, uploadOrigin: string, length: number) {
  const presigned = PresignSchema.parse(value);
  const url = new URL(presigned.url);
  if (url.protocol !== "https:" || url.origin !== uploadOrigin || url.username || url.password || url.hash) {
    throw new Error("Invalid debug report upload URL");
  }
  const headers = new Headers();
  for (const [name, values] of Object.entries(presigned.headers)) {
    const lower = name.toLowerCase();
    if (lower === "content-length" && (values.length !== 1 || values[0] !== String(length))) {
      throw new Error("Invalid debug report upload length");
    }
    // The browser sets Host and Content-Length itself; anything else is not part of the contract.
    if (lower === "content-type" || lower === "if-none-match" || lower.startsWith("x-amz-")) {
      for (const value of values) headers.append(name, value);
    }
  }
  if (headers.get("if-none-match") !== "*") throw new Error("Debug report upload must be create-only");
  return { url, headers };
}
