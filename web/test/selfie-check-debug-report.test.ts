import { expect, spyOn, test } from "bun:test";
import { MAX_DEBUG_MILESTONES, SelfieCheckDebugReportSchema, type SelfieCheckDebugReport } from "../lib/selfie-check-debug-report-schema";
import { uploadDebugReport } from "../lib/debug-report";
import { createSelfieCheckDiagnostics } from "../lib/selfie-check-debug-report";

const DEBUG_REPORT_ID = `03${"0f".repeat(32)}`;
const reportId = async () => DEBUG_REPORT_ID;
const storedConsent = { current: () => "granted" as const };
const granted = () => true;
// Reports are sent after the report id resolves, a few microtasks after the attempt finishes.
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const config = { apiOrigin: "https://presign.example", uploadOrigin: "https://reports.example" };
const uploadUrl = `${config.uploadOrigin}/report.json?signature=test`;
const report = {
  sessionId: "00000000-0000-4000-8000-000000000001",
  ts: 123,
  metadata: {
    schemaVersion: 1,
    os: "web",
    debugReportId: DEBUG_REPORT_ID,
    flowId: "00000000-0000-4000-8000-000000000002",
    environment: "sandbox",
    stage: "poseguard",
    outcome: { type: "rejected", reason: "quality_rejected", step: 2 },
    elapsedMs: 30,
    milestones: [{ stage: "camera", elapsedMs: 0 }, { stage: "poseguard", elapsedMs: 5 }],
  },
} satisfies SelfieCheckDebugReport;

test("reports once per failed attempt with bounded context and a shared opaque flow ID", async () => {
  const reports: SelfieCheckDebugReport[] = [];
  const diagnostics = createSelfieCheckDiagnostics(storedConsent, reportId, () => async report => { reports.push(SelfieCheckDebugReportSchema.parse(report)); });
  const start = diagnostics.forFlow("sandbox");
  expect(start("passkey")).toBeUndefined();
  diagnostics.setConsent("granted");
  const first = start("passkey")!;
  for (let index = 0; index < MAX_DEBUG_MILESTONES; index++) {
    first.enter("camera");
    first.enter("poseguard");
  }
  first.finish({ type: "rejected", reason: "quality_rejected", step: 2 });
  first.fail(new Error("private message"));
  const retry = start("enrollment_poll")!;
  retry.finish({ type: "pending", reason: "enrollment_pending" });
  const success = start("credential_store")!;
  success.finish();
  success.fail(new Error("late failure"));
  await settle();

  expect(reports).toHaveLength(2);
  // Unix seconds, not milliseconds.
  expect(Math.abs(reports[0]!.ts - Date.now() / 1000)).toBeLessThan(60);
  expect(reports[0]?.metadata).toMatchObject({ environment: "sandbox", stage: "poseguard", outcome: report.metadata.outcome, debugReportId: DEBUG_REPORT_ID });
  expect(reports[0]?.metadata.milestones).toHaveLength(MAX_DEBUG_MILESTONES);
  expect(reports[1]?.metadata.outcome).toEqual({ type: "pending", reason: "enrollment_pending" });
  expect(reports[0]?.metadata.flowId).toBe(reports[1]?.metadata.flowId);
  expect(reports[0]?.sessionId).not.toBe(reports[1]?.sessionId);
  expect(JSON.stringify(reports)).not.toContain("private message");
});

test("revoking consent abandons active attempts and prevents queued reports", async () => {
  const reports: SelfieCheckDebugReport[] = [];
  const diagnostics = createSelfieCheckDiagnostics(storedConsent, reportId, () => async report => { reports.push(report); });
  diagnostics.setConsent("granted");
  const start = diagnostics.forFlow("staging");
  const active = start("passkey")!;
  start("camera")!.fail(new DOMException("private", "NotAllowedError"));
  diagnostics.setConsent("denied");
  expect(active.finished).toBe(true);
  expect(start("passkey")).toBeUndefined();
  diagnostics.setConsent("granted");
  active.finish({ type: "cancelled", reason: "user_cancelled" });
  await settle();
  expect(reports).toEqual([]);
});

test("sends nothing without a report id, and tracks no attempt where uploads are off", async () => {
  const uploads: SelfieCheckDebugReport[] = [];
  const upload = async (report: SelfieCheckDebugReport) => { uploads.push(report); };
  // No id: stored consent is not granted, or storage is blocked.
  const withoutId = createSelfieCheckDiagnostics(storedConsent, async () => undefined, () => upload);
  withoutId.setConsent("granted");
  withoutId.forFlow("staging")("camera")!.fail(new Error("failed"));
  // Consent revoked while the id is created.
  const pendingId = Promise.withResolvers<string | undefined>();
  const revoked = createSelfieCheckDiagnostics(storedConsent, () => pendingId.promise, () => upload);
  revoked.setConsent("granted");
  revoked.forFlow("staging")("camera")!.fail(new Error("failed"));
  revoked.setConsent("denied");
  pendingId.resolve(DEBUG_REPORT_ID);
  const off = createSelfieCheckDiagnostics(storedConsent, reportId, () => undefined);
  off.setConsent("granted");
  expect(off.forFlow("production")("camera")).toBeUndefined();
  await settle();
  expect(uploads).toEqual([]);
});

test("production builds have no upload configured, so nothing is tracked or sent", () => {
  const diagnostics = createSelfieCheckDiagnostics(storedConsent, reportId);
  diagnostics.setConsent("granted");
  expect(diagnostics.forFlow("production")("camera")).toBeUndefined();
  expect(diagnostics.forFlow("staging")("camera")).toBeDefined();
});

test("the report schema requires a compressed public key as the debug report id and a canonical session id", () => {
  expect(SelfieCheckDebugReportSchema.safeParse(report).success).toBe(true);
  for (const debugReportId of [`04${"0f".repeat(32)}`, `02${"0F".repeat(32)}`, `02${"0f".repeat(31)}`, undefined]) {
    expect(SelfieCheckDebugReportSchema.safeParse({ ...report, metadata: { ...report.metadata, debugReportId } }).success).toBe(false);
  }
  expect(SelfieCheckDebugReportSchema.safeParse({ ...report, sessionId: "00000000-0000-4000-8000-00000000000A" }).success).toBe(false);
  expect(SelfieCheckDebugReportSchema.safeParse({ ...report, metadata: { ...report.metadata, PCPFaceCaptureId: "capture" } }).success).toBe(false);
});

test("presigns and uploads the exact allowed report bytes with create-only headers", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(SelfieCheckDebugReportSchema.parse(report)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({
      url: uploadUrl,
      headers: { "Content-Type": ["application/json"], "Content-Length": [String(bytes.length)],
        "If-None-Match": ["*"], "X-Amz-Checksum-Sha256": ["checksum"], Authorization: ["untrusted"] },
    }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  try {
    await uploadDebugReport(report, config, new AbortController().signal, granted);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, presign] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`${config.apiOrigin}/api/v1/data/debug-reports`);
    expect(presign?.method).toBe("POST");
    expect(presign?.credentials).toBe("omit");
    // Both requests can outlive a page that is being left.
    expect(presign?.keepalive).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(presign?.body as Uint8Array))).toEqual({
      debugReportId: DEBUG_REPORT_ID, issuerSchemaId: 11, sessionId: report.sessionId,
      sha256: Buffer.from(digest).toString("hex"), contentLength: bytes.length,
    });
    const [signedUrl, upload] = fetch.mock.calls[1]!;
    expect(String(signedUrl)).toBe(uploadUrl);
    expect(upload?.body).toEqual(bytes);
    expect(upload?.credentials).toBe("omit");
    expect(upload?.keepalive).toBe(true);
    expect(Object.fromEntries(new Headers(upload?.headers))).toEqual({
      "content-type": "application/json", "if-none-match": "*", "x-amz-checksum-sha256": "checksum",
    });
  } finally {
    fetch.mockRestore();
  }
});

test.each([
  { url: "https://other.example/report.json", headers: { "If-None-Match": ["*"] } },
  { url: uploadUrl, headers: {} },
  { url: uploadUrl, headers: { "If-None-Match": ["*"], "Content-Length": ["1"] } },
])("rejects an invalid presign response without uploading the report", async presigned => {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(presigned));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await uploadDebugReport(report, config, new AbortController().signal, granted);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("selfie_check_debug_upload_failed", { stage: "presign", status: undefined, reason: "Error" });
  } finally {
    fetch.mockRestore();
    warn.mockRestore();
  }
});

test("rejects extra fields before presign and reports failed PUTs without exposing report data", async () => {
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ url: uploadUrl, headers: { "If-None-Match": ["*"] } }))
    .mockResolvedValueOnce(new Response("private upstream body", { status: 503 }));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const signal = new AbortController().signal;
  try {
    const invalid = { ...report, metadata: { ...report.metadata, rawError: "private message" } };
    await uploadDebugReport(invalid, config, signal, granted);
    expect(fetch).not.toHaveBeenCalled();
    await uploadDebugReport(report, config, signal, granted);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith("selfie_check_debug_upload_failed", { stage: "upload", status: 503, reason: "Error" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(uploadUrl);
  } finally {
    fetch.mockRestore();
    warn.mockRestore();
  }
});

test("revoking consent during presign prevents the report body from being uploaded", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const fetch = spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL) => {
    expect(String(input)).toBe(`${config.apiOrigin}/api/v1/data/debug-reports`);
    started.resolve();
    return pending.promise;
  }) as typeof globalThis.fetch);
  const consent = new AbortController();
  try {
    const upload = uploadDebugReport(report, config, consent.signal, granted);
    await started.promise;
    consent.abort();
    pending.resolve(Response.json({ url: uploadUrl, headers: { "If-None-Match": ["*"] } }));
    await upload;
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test("a rejected presign or a non-HTTPS API origin never uploads", async () => {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 403 }));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await uploadDebugReport(report, config, new AbortController().signal, granted);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith("selfie_check_debug_upload_failed", { stage: "presign", status: 403, reason: "Error" });
    await uploadDebugReport(report, { ...config, apiOrigin: "http://presign.example" }, new AbortController().signal, granted);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
    warn.mockRestore();
  }
});

test("a presign that times out ends the attempt without uploading", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const fetch = spyOn(globalThis, "fetch").mockImplementation(((_input: RequestInfo | URL, init?: RequestInit) => {
    deadline.abort(new DOMException("The deadline passed.", "TimeoutError"));
    return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) reject(init.signal.reason);
    });
  }) as typeof globalThis.fetch);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await uploadDebugReport(report, config, new AbortController().signal, granted);
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("selfie_check_debug_upload_failed", { stage: "presign", status: undefined, reason: "TimeoutError" });
  } finally {
    timeout.mockRestore();
    fetch.mockRestore();
    warn.mockRestore();
  }
});

test("consent withdrawn in another tab during presign stops the PUT before this tab hears of it", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const fetch = spyOn(globalThis, "fetch").mockImplementation(((_input: RequestInfo | URL) => {
    started.resolve();
    return pending.promise;
  }) as typeof globalThis.fetch);
  let stored = true;
  try {
    // Nothing aborts the signal: only the stored choice has changed.
    const upload = uploadDebugReport(report, config, new AbortController().signal, () => stored);
    await started.promise;
    stored = false;
    pending.resolve(Response.json({ url: uploadUrl, headers: { "If-None-Match": ["*"] } }));
    await upload;
    expect(fetch).toHaveBeenCalledTimes(1);
    // Nor does a withdrawn choice let the presign start.
    await uploadDebugReport(report, config, new AbortController().signal, () => stored);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test("each upload reads stored consent, and the report id is resolved when the attempt starts", async () => {
  let stored: "granted" | "denied" = "granted";
  const grants: boolean[] = [];
  let idRequests = 0;
  const diagnostics = createSelfieCheckDiagnostics({ current: () => stored }, async () => { idRequests++; return DEBUG_REPORT_ID; },
    () => async (_report, _signal, granted) => { grants.push(granted()); });
  diagnostics.setConsent("granted");
  const attempt = diagnostics.forFlow("staging")("capture")!;
  expect(idRequests).toBe(1);
  attempt.finish({ type: "interrupted", reason: "page_left" });
  await settle();
  stored = "denied";
  const later = diagnostics.forFlow("staging")("capture")!;
  later.finish({ type: "interrupted", reason: "tab_backgrounded" });
  await settle();
  expect(grants).toEqual([true, false]);
  expect(idRequests).toBe(2);
});
