import { use, useEffect, useRef, useState } from "react";
import type { RunPoseGuard } from "../lib/poseguard/enrollment";
import { CaptureScreenContext } from "../AppShell";
import { captureFailure, INITIAL_CAPTURE_STATE, type CaptureState } from "../lib/selfie-capture";
import { CameraLoading } from "./CameraLoading";
import { CaptureProgressRing } from "./CaptureProgressRing";
import { ProcessingStatus, type EndAction } from "./ProcessingStatus";
import { PoseGuidance } from "./PoseGuidance";
import PoseGuardDiagnostics from "./PoseGuardDiagnostics";
import { bumperGap, PoseTargetIndicator } from "./PoseTargetIndicator";
import { logCaptureFailure } from "../lib/flow-logging";
import { actions, completionTitle } from "./styles";
import { Button } from "../design/Button";
import { iconButtonStyle } from "../design/buttons";
import { Icon } from "../design/Icon";
import type { SelfieCheckDiagnosticAttempt } from "../lib/selfie-check-debug-report";

// 11 units inside the ring viewBox, scaling with the aperture on narrow screens.
const APERTURE_INSET = "absolute inset-x-[calc(11/345.005*100%)] inset-y-[calc(11/481.637*100%)]";
// Reserve vertical space for camera guidance, controls, and safe-area padding.
const CAMERA_WIDTH = "w-[min(345px,max(60px,calc((var(--experience-height)_-_292px)*0.7163)))]";

/** The camera screen: captures with PoseGuard and enrolls through `enroll`, ending on "You're all set". */
export default function SelfieCheck({ onClose, backLabel, enroll, endAction, onReturn, fromRequest = false, beginDiagnosticAttempt }: {
  onClose: () => void;
  backLabel: string;
  enroll: RunPoseGuard;
  fromRequest?: boolean;
  /** What the end screen offers besides the way back to the authenticator. */
  endAction?: EndAction;
  /** Returns to an authenticator that is already open; without it the end screen links to `/authenticator`. */
  onReturn?: () => void;
  /** Starts the failure report for one capture attempt; absent outside a request flow. */
  beginDiagnosticAttempt?: () => SelfieCheckDiagnosticAttempt | undefined;
}) {
  const setCaptureActive = use(CaptureScreenContext);
  useEffect(() => { setCaptureActive(true); return () => setCaptureActive(false); }, [setCaptureActive]);
  const video = useRef<HTMLVideoElement>(null);
  const controller = useRef<AbortController | null>(null);
  const enrollmentFinished = useRef(false);
  const beginDiagnostics = useRef(beginDiagnosticAttempt);
  const captureDiagnostic = useRef<SelfieCheckDiagnosticAttempt | undefined>(undefined);
  useEffect(() => { beginDiagnostics.current = beginDiagnosticAttempt; }, [beginDiagnosticAttempt]);
  const [state, setState] = useState<CaptureState>(INITIAL_CAPTURE_STATE);
  const [departingRing, setDepartingRing] = useState<CaptureState>();
  const [attempt, setAttempt] = useState(0);
  const [allSet, setAllSet] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);

  const restart = () => {
    controller.current?.abort();
    setDepartingRing(undefined);
    setState(INITIAL_CAPTURE_STATE); setAttempt(value => value + 1);
  };
  const close = () => { controller.current?.abort(); onClose(); };

  useEffect(() => {
    const pause = () => {
      controller.current?.abort();
      setDepartingRing(undefined);
      setVisible(false);
      setState({ phase: "paused", title: "Your camera is off", hint: "Return to this page to start fresh.", progress: 0, cameraReady: false });
    };
    const visibility = () => {
      if (enrollmentFinished.current) return;
      if (document.hidden) {
        if (controller.current && !controller.current.signal.aborted) {
          captureDiagnostic.current?.finish({ type: "interrupted", reason: "tab_backgrounded" });
        }
        pause();
      }
      else { setState(INITIAL_CAPTURE_STATE); setVisible(true); setAttempt(value => value + 1); }
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pause);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pause);
    };
  }, []);

  useEffect(() => {
    if (!visible || !video.current) return;
    const active = new AbortController();
    controller.current = active;
    const diagnostic = beginDiagnostics.current?.();
    captureDiagnostic.current = diagnostic;
    let lastLivePose: CaptureState | undefined;
    void enroll(video.current, active.signal, next => {
      if (active.signal.aborted) return;
      if (next.cameraReady) lastLivePose = next;
      else if (next.phase !== "checking") lastLivePose = undefined;
      setDepartingRing(next.phase === "checking" && !next.cameraReady ? lastLivePose : undefined);
      setState(next);
    }, diagnostic).then(outcome => {
      if (active.signal.aborted) return;
      enrollmentFinished.current = outcome !== "pending";
      if (outcome === "completed") { setAllSet(true); return; }
      const title = {
        duplicate: "Face already enrolled",
        failed: "Enrollment failed",
        pending: "Enrollment pending",
      }[outcome];
      setState({ phase: outcome === "pending" ? "pending" : "complete", title, hint: "", progress: outcome === "pending" ? 1 : 0, cameraReady: false });
    }).catch(error => {
      if (active.signal.aborted) return;
      diagnostic?.fail(error);
      active.abort();
      logCaptureFailure(error);
      setState(captureFailure(error));
    });
    return () => {
      active.abort();
      if (controller.current === active) controller.current = null;
    };
  }, [attempt, visible, enroll]);

  const complete = state.phase === "complete";
  const processing = allSet || (state.phase === "checking" && !state.cameraReady);
  const handoff = processing && !allSet && departingRing !== undefined;
  const ringState = handoff ? departingRing : state;
  const pill = state.cameraReady && !processing && ["framing", "holding", "captured", "checking"].includes(state.phase);

  return <section data-request-camera={fromRequest || undefined} className="relative flex min-h-0 w-full flex-1 flex-col overflow-y-auto bg-surface-page pb-[max(20px,env(safe-area-inset-bottom))]"
    data-camera-handoff={handoff} data-state={state.phase} data-camera-ready={state.cameraReady} aria-label="Selfie capture">
    <header className="relative z-10 flex shrink-0 [--close-inset:max(20px,env(safe-area-inset-top),env(safe-area-inset-left))] pt-(--close-inset) pl-(--close-inset)">
      <button className={iconButtonStyle("secondary40")} type="button" aria-label={backLabel} onClick={close}><Icon icon="xmark" className="size-5" /></button>
    </header>
    {state.phase === "error" ? <div className="flex flex-1 flex-col items-center px-6 min-[600px]:px-10">
      <div role="status" className="flex w-full max-w-[345px] flex-1 flex-col items-center justify-center gap-3 py-8 text-center">
        <h1 className={completionTitle} data-testid="selfie-guidance">{state.title}</h1>
        {state.hint && <p className="text-b1 text-foreground-secondary">{state.hint}</p>}
      </div>
      <div className={actions}><Button buttonStyle="primary48" className="w-full" onClick={restart}>Try again</Button></div>
    </div> : <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-2 text-center min-[600px]:px-10">
      <h1 className="sr-only">Proof of Presence</h1>
      {processing && <ProcessingStatus title={state.title} hint={state.hint} done={allSet} endAction={endAction} onReturn={onReturn} />}
      {!pill && !processing && <div role="status" aria-live="polite" aria-atomic="true" className="flex min-h-16 w-full flex-col justify-end text-center">
        <h2 className="text-b2 text-foreground-primary" data-testid="selfie-guidance">{state.title}</h2>
        {state.hint && <p className="mx-auto mt-1 max-w-[330px] text-b2 text-foreground-secondary">{state.hint}</p>}
      </div>}
      <div className={`relative aspect-[345.005/481.637] ${CAMERA_WIDTH} max-w-full ${processing ? "hidden" : ""} ${handoff ? "motion-safe:block motion-safe:animate-oval-exit" : ""}`} data-testid="selfie-camera-stage">
        <div hidden={processing} className={`camera-aperture ${APERTURE_INSET} overflow-hidden rounded-[50%] bg-background-secondary`}>
          <video className={`size-full object-cover -scale-x-100 transition-opacity duration-250 ease-[ease] ${state.cameraReady ? "opacity-100" : "opacity-0"} ${complete ? "hidden" : ""}`} ref={video} autoPlay playsInline muted aria-label="Your camera preview" />
        </div>
        <CaptureProgressRing progress={ringState.progress} gap={ringState.target ? bumperGap(ringState.target) : undefined} />
        {state.target && <PoseTargetIndicator target={state.target} aligned={state.phase === "holding"} />}
        {pill && <PoseGuidance state={state} />}
        {state.phase === "starting" && !state.cameraReady && <CameraLoading key={attempt} />}
      </div>
      {(complete || state.phase === "pending") && <div className="flex w-full justify-center gap-2">
        {complete
          ? <Button buttonStyle="secondary48" className="max-w-45 flex-1" onClick={close}>{backLabel}</Button>
          : <Button buttonStyle="secondary48" className="max-w-45 flex-1" onClick={restart}>Check status</Button>}
      </div>}
    </div>}
    {import.meta.env.POSEGUARD_DIAGNOSTICS && <PoseGuardDiagnostics />}
  </section>;
}
