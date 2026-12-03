import { ENVIRONMENTS } from "../../config/environment";
import {
  MAX_DEBUG_MILESTONES,
  type DiagnosticMilestone, type DiagnosticOutcome, type DiagnosticStage, type SelfieCheckDebugReport,
} from "./selfie-check-debug-report-schema";
import type { ConsentState } from "./consent";
import { uploadDebugReport } from "./debug-report";
import { RequestExpiredError } from "./proof-request";

type RequestEnvironment = SelfieCheckDebugReport["metadata"]["environment"];

export type SelfieCheckDiagnosticAttempt = {
  readonly finished: boolean;
  enter: (stage: DiagnosticStage) => void;
  finish: (outcome?: DiagnosticOutcome) => void;
  fail: (error: unknown) => void;
};

type Upload = (report: SelfieCheckDebugReport, signal: AbortSignal) => Promise<void>;
/** The uploader for a request environment, or undefined where uploads are off. */
type Uploads = (environment: RequestEnvironment) => Upload | undefined;

/**
 * Collects one failure report per failed Selfie Check attempt while analytics consent is granted.
 * `reportId` is the browser's debug report id (see `TelemetrySeeds`); without one, nothing is sent.
 */
export function createSelfieCheckDiagnostics(reportId: () => Promise<string | undefined>, uploads: Uploads = configuredUpload) {
  let consent: AbortController | undefined;
  return {
    setConsent(state: ConsentState) {
      if (state === "granted") consent ??= new AbortController();
      else {
        consent?.abort();
        consent = undefined;
      }
    },
    forRequest(environment: RequestEnvironment) {
      const upload = uploads(environment);
      let flowId: string | undefined;
      return (stage: DiagnosticStage): SelfieCheckDiagnosticAttempt | undefined => {
        if (!consent || !upload) return;
        try {
          flowId ??= crypto.randomUUID();
          return createAttempt(flowId, environment, stage, consent.signal, reportId, upload);
        } catch {
          reportFailure();
        }
      };
    },
  };
}

function createAttempt(
  flowId: string, environment: RequestEnvironment, initialStage: DiagnosticStage,
  signal: AbortSignal, reportId: () => Promise<string | undefined>, upload: Upload,
): SelfieCheckDiagnosticAttempt {
  const sessionId = crypto.randomUUID();
  const started = performance.now();
  let stage = initialStage;
  let finished = false;
  let milestones: DiagnosticMilestone[] = [{ stage, elapsedMs: 0 }];
  const discard = () => finish();
  signal.addEventListener("abort", discard, { once: true });

  return {
    get finished() { return finished; },
    enter(next) {
      if (finished || next === stage) return;
      stage = next;
      if (milestones.length === MAX_DEBUG_MILESTONES) milestones.shift();
      milestones.push({ stage, elapsedMs: elapsed() });
    },
    finish,
    fail(error) { finish(failureOutcome(error, stage)); },
  };

  function finish(outcome?: DiagnosticOutcome) {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", discard);
    const recent = milestones;
    milestones = [];
    if (!outcome || signal.aborted) return;
    const ts = Date.now();
    const metadata = { schemaVersion: 1, os: "web", flowId, environment, stage, elapsedMs: elapsed(), outcome, milestones: recent } as const;
    void (async () => {
      // The id's seed exists only while stored consent is granted, so a revocation in another tab also stops the upload.
      const debugReportId = await reportId();
      if (debugReportId === undefined || signal.aborted) return;
      await upload({ sessionId, ts, metadata: { ...metadata, debugReportId } }, signal);
    })().catch(() => {
      if (!signal.aborted) reportFailure();
    });
  }

  function elapsed() {
    return Math.round(performance.now() - started);
  }
}

function failureOutcome(error: unknown, stage: DiagnosticStage): DiagnosticOutcome {
  if (error instanceof RequestExpiredError) return { type: "expired", reason: "request_expired" };
  const name = error instanceof Error ? error.name : undefined;
  switch (name) {
    case "TimeoutError": return { type: "failed", reason: "timeout" };
    case "NotAllowedError": return { type: "failed", reason: stage === "passkey" ? "passkey_not_allowed" : "permission_denied" };
    case "NotFoundError":
    case "NotReadableError": return { type: "failed", reason: "device_unavailable" };
    case "AbortError": return { type: "failed", reason: "aborted" };
    default: return { type: "failed", reason: "operation_failed" };
  }
}

function configuredUpload(environment: RequestEnvironment): Upload | undefined {
  const config = ENVIRONMENTS[environment === "production" ? "production" : "staging"].debugReports;
  return config ? (report, signal) => uploadDebugReport(report, config, signal) : undefined;
}

function reportFailure() {
  // eslint-disable-next-line no-console -- Report collection failures without attaching input or exception details.
  console.warn("selfie_check_debug_report_failed");
}
