import { lazy, Suspense, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnalyticsConsentContext, CaptureScreenContext, RequestControlsContext } from "../AppShell";
import { RequestIntro } from "./RequestIntro";
import { RequestCompletion } from "./RequestCompletion";
import { ProcessingStatus, type EndAction } from "../components/ProcessingStatus";
import { checkRequestCredentials, publicRequestUnsupportedReason, type IncomingRequest } from "../lib/incoming-request";
import { checkExpiry, RequestExpiredError } from "../lib/proof-request";
import type { RequestWalletSession } from "../lib/wallet-session";
import { WalletTakenOverError, walletOpenErrorMessage } from "../lib/wallet-errors";
import type { WalletKit } from "../lib/walletkit";
import { abortable, onAbort } from "../lib/async";
import { captureAnalyticsEvent, type AnalyticsSession } from "../lib/analytics-transport";
import type { AnalyticsEventName, AnalyticsEventProperties } from "../lib/analytics-events";
import type { ConsentClient } from "../lib/consent";
import { createPresenceEnrollment, holdingBusy, PoseGuardRejectedError, presenceIssuer, type RunPresenceEnrollment } from "../lib/poseguard/enrollment";
import { ProofReplayedError, proveAndDeliver } from "../lib/prove";
import { captureFrame, requestFrame } from "../components/styles";

const ProofOfPresence = lazy(() => import("../components/ProofOfPresence"));
// Shown once a credential is in the wallet, while the proof is created and sent.
const PROVING = { title: "Credential received", hint: "Generating proof" };
const APP_NOT_NOTIFIED = "The requesting app could not be notified. Return there to start again.";

type CredentialSource = AnalyticsEventProperties<"proof_of_presence_shared">["credential_source"];
type Flow =
  | { stage: "intro" | "proving" | "all-set" | "cancelled" | "expired" | "replayed" | "unavailable" | "handed-off" }
  | { stage: "capture"; enroll: RunPresenceEnrollment }
  | { stage: "error"; detail: string };

/**
 * Answers an app's request with a credential the wallet holds, or enrolls a Proof of Presence
 * credential through the environment's issuer first. A request neither can satisfy is declined.
 */
export function PublicRequestFlow({ incoming, loading, failed, expired, onDispose, onUnlock }: {
  incoming: IncomingRequest | null;
  loading: boolean;
  failed: boolean;
  expired: boolean;
  onDispose: () => void;
  onUnlock: (signal: AbortSignal, progress: (message: string) => void) => Promise<RequestWalletSession>;
}) {
  const [flow, setFlow] = useState<Flow>({ stage: "intro" });
  // Kept once the request is acted on: end screens link back to the app after it is disposed.
  const [keptReturnUrl, setReturnUrl] = useState<string>();
  const returnUrl = incoming?.returnUrl ?? keptReturnUrl;
  const [notice, setNotice] = useState<string>();
  const [departingRequester, setDepartingRequester] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [openProgress, setOpenProgress] = useState("Opening authenticator…");
  const operation = useRef<AbortController | null>(null);
  const declining = useRef<AbortController | null>(null);
  const session = useRef<RequestWalletSession | null>(null);
  const unsupported = incoming ? publicRequestUnsupportedReason(incoming) : undefined;
  const preference = use(AnalyticsConsentContext);
  const analyticsConsent = preference?.enabled ?? false;
  const consentClient = preference?.client;
  const setCaptureActive = use(CaptureScreenContext);
  const analytics = useMemo(
    () => incoming && consentClient ? createRequestAnalytics(incoming, consentClient) : null,
    [incoming, consentClient],
  );

  useEffect(() => {
    if (!analytics || !analyticsConsent || loading || failed || expired || unsupported) return;
    return analytics.enable();
  }, [analytics, analyticsConsent, loading, failed, expired, unsupported]);

  // The screen calls this before starting its first attempt.
  const setRequestCaptureActive = useCallback((active: boolean) => {
    setCaptureActive(active);
    analytics?.setCameraActive(active);
  }, [setCaptureActive, analytics]);

  const proving = flow.stage === "proving" || flow.stage === "all-set";
  const setControlsHidden = use(RequestControlsContext);
  useLayoutEffect(() => {
    setControlsHidden(proving);
    return () => setControlsHidden(false);
  }, [proving, setControlsHidden]);

  const stop = useCallback(() => {
    operation.current?.abort(new DOMException("The request flow stopped.", "AbortError")); operation.current = null;
    session.current?.dispose(); session.current = null;
  }, []);
  useEffect(() => {
    const leave = () => { stop(); declining.current?.abort(); };
    window.addEventListener("pagehide", leave);
    return () => { leave(); window.removeEventListener("pagehide", leave); };
  }, [stop]);
  useEffect(() => { if (expired) stop(); }, [expired, stop]);

  /**
   * Ends the request on a final screen. A request handed off to another tab sends the app
   * nothing: that tab may be answering this same request.
   */
  const end = useCallback((stage: "all-set" | "cancelled" | "expired" | "replayed" | "unavailable" | "handed-off") => {
    stop();
    setFlow({ stage });
    onDispose();
  }, [onDispose, stop]);

  /** Ends the request and tells the app it will get no proof, so it stops waiting. */
  const decline = useCallback(async (request: IncomingRequest, stage: "cancelled" | "unavailable") => {
    if (declining.current) return;
    const controller = new AbortController();
    declining.current = controller;
    setReturnUrl(request.returnUrl);
    end(stage);
    try {
      await request.cancel(AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
    } catch {
      if (!controller.signal.aborted) setNotice(APP_NOT_NOTIFIED);
    } finally {
      if (declining.current === controller) declining.current = null;
    }
  }, [end]);

  /** Proves and delivers. Resolves false when this action was proved before. */
  const answer = useCallback(async (request: IncomingRequest, wallet: WalletKit, signal: AbortSignal, credentialSource: CredentialSource): Promise<boolean> => {
    try {
      await proveAndDeliver(request, wallet, signal);
    } catch (cause) {
      if (!(cause instanceof ProofReplayedError)) throw cause;
      end("replayed");
      return false;
    }
    analytics?.capture("proof_of_presence_shared", { rp_id: request.proof.rp_id, credential_source: credentialSource });
    return true;
  }, [analytics, end]);

  const start = useCallback(async () => {
    // The request screen's Continue tap is the gesture that opens the passkey.
    if (loading || !incoming || failed || expired || unsupported || flow.stage !== "intro" || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(310_000)]);
    setReturnUrl(incoming.returnUrl);
    setOpening(true); setOpenProgress("Opening authenticator…");
    try {
      checkExpiry(incoming.proof);
      const current = await abortable(onUnlock(deadline, message => {
        if (!deadline.aborted) setOpenProgress(message);
      }).then(value => {
        if (deadline.aborted) { value.dispose(); deadline.throwIfAborted(); }
        // Another tab took the wallet and has already stopped its worker here.
        session.current = value;
        onAbort(value.takenOver, () => { if (session.current === value) end("handed-off"); });
        return value;
      }), deadline);
      const ready = await abortable(current.ready, deadline);
      if ("error" in ready) throw ready.error;
      const credentials = await checkRequestCredentials(incoming, ready.wallet, deadline);
      checkExpiry(incoming.proof);

      if (credentials.satisfied) {
        setDepartingRequester(incoming.label);
        setFlow({ stage: "proving" });
        const release = await current.holdBusy();
        try {
          if (await answer(incoming, ready.wallet, deadline, "existing")) end("all-set");
        } finally { release(); }
        return;
      }
      const issuer = presenceIssuer();
      if (!issuer || !credentials.canEnrollPresence) {
        void decline(incoming, "unavailable");
        return;
      }
      const enroll = createPresenceEnrollment(ready.wallet, issuer, controller.signal);
      const rp = { rp_id: incoming.proof.rp_id };
      // A tab that opens later is refused while a capture, issuance or proof runs here, and
      // while a submitted capture is unresolved: only this tab can recover its credential.
      setDepartingRequester(incoming.label);
      const run = holdingBusy(enroll, () => current.holdBusy(), async (signal, update) => {
        analytics?.capture("presence_check_succeeded", rp);
        update({ phase: "checking", ...PROVING, progress: 1, cameraReady: false });
        // A replayed action replaces the capture screen, so its outcome is never shown.
        if (await answer(incoming, ready.wallet, AbortSignal.any([signal, controller.signal]), "enrolled")) {
          stop();
          onDispose();
        }
      }, controller.signal);
      setFlow({
        stage: "capture", enroll: async (video, signal, update) => {
          try {
            return await run(video, signal, update);
          } catch (error) {
            if (!signal.aborted && !controller.signal.aborted && error instanceof PoseGuardRejectedError) {
              analytics?.capture("presence_check_failed", { ...rp, reason: error.reason });
            }
            throw error;
          }
        },
      });
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof RequestExpiredError) end("expired");
      else if (cause instanceof WalletTakenOverError) end("handed-off");
      else { stop(); setFlow({ stage: "error", detail: walletOpenErrorMessage(cause) }); }
    } finally { setOpening(false); }
  }, [loading, incoming, failed, expired, unsupported, flow.stage, onUnlock, onDispose, stop, end, answer, analytics, decline]);

  const cancel = () => { if (incoming) void decline(incoming, "cancelled"); else end("cancelled"); };
  const endAction: EndAction | undefined = returnUrl ? { label: "Return to the app", href: returnUrl } : undefined;

  if (flow.stage === "error") return <div className={requestFrame}>
    <RequestCompletion state="error" detail={flow.detail} returnUrl={returnUrl} onRetry={() => {
      setDepartingRequester(undefined);
      setFlow({ stage: "intro" });
    }} />
  </div>;

  // Expiry unmounts an unfinished capture.
  if (flow.stage === "capture" && expired) return <div className={requestFrame}>
    <RequestCompletion state="expired" returnUrl={returnUrl} />
  </div>;

  if (flow.stage === "cancelled" || flow.stage === "expired" || flow.stage === "replayed" ||
    flow.stage === "unavailable" || flow.stage === "handed-off") return <div className={requestFrame}>
    <RequestCompletion state={flow.stage} returnUrl={flow.stage === "handed-off" ? undefined : returnUrl} detail={notice} />
  </div>;

  const intro = flow.stage === "intro";
  return <div className={captureFrame}>
    {proving && <section data-request-destination className={captureFrame} aria-label="Proof of Presence">
      <ProcessingStatus title={PROVING.hint} done={flow.stage === "all-set"} endAction={endAction} />
    </section>}
    {flow.stage === "capture" && <CaptureScreenContext value={setRequestCaptureActive}>
      <Suspense fallback={<p className="sr-only" role="status">Opening Proof of Presence…</p>}>
        <div data-request-destination className={captureFrame} data-testid="request-frame">
          <ProofOfPresence fromRequest onClose={cancel} backLabel="Cancel check" enroll={flow.enroll} endAction={endAction} />
        </div>
      </Suspense>
    </CaptureScreenContext>}
    {(intro || departingRequester !== undefined) && <div
      className={`${requestFrame} ${intro ? "flex-1" : "departing-intro"}`}
      inert={!intro} aria-hidden={!intro || undefined}
      onAnimationEnd={event => {
        if (!intro && event.target === event.currentTarget) setDepartingRequester(undefined);
      }}>
      <RequestIntro
        state={!intro ? "ready" : loading ? "verifying" : expired ? "expired" : failed || !incoming ? "invalid" : unsupported ? "unsupported" : "ready"}
        rp={intro ? incoming?.label : departingRequester}
        reason={unsupported}
        returnUrl={incoming?.returnUrl}
        pending={opening || !intro ? openProgress : undefined}
        onStart={() => void start()}
        onCancel={cancel}
      />
    </div>}
  </div>;
}

function createRequestAnalytics(incoming: IncomingRequest, consentClient: ConsentClient) {
  const rp = { rp_id: incoming.proof.rp_id };
  const session: AnalyticsSession = {};
  const reported = new Set<AnalyticsEventName>();
  let allowed = false;
  let cameraActive = false;
  return {
    enable() {
      allowed = true;
      document.addEventListener("visibilitychange", reportWhenVisible);
      reportWhenVisible();
      return () => {
        allowed = false;
        document.removeEventListener("visibilitychange", reportWhenVisible);
      };
    },
    setCameraActive(active: boolean) {
      cameraActive = active;
      if (active) reportWhenVisible();
    },
    capture,
  };

  function reportWhenVisible() {
    if (document.hidden || Date.now() >= incoming.proof.expires_at * 1000) return;
    capture("proof_of_presence_request_opened", rp);
    if (cameraActive) capture("presence_check_initiated", rp);
  }

  function capture<Event extends AnalyticsEventName>(event: Event, properties: AnalyticsEventProperties<Event>) {
    if (!allowed || reported.has(event)) return;
    if ((event === "presence_check_failed" || event === "presence_check_succeeded") &&
        (!cameraActive || !reported.has("presence_check_initiated"))) return;
    if (event !== "presence_check_failed") reported.add(event);
    void captureAnalyticsEvent(event, properties, session, consentClient);
  }
}
