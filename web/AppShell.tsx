import { Outlet } from "@tanstack/react-router";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppLayout } from "./components/AppLayout";
import { ConsentScreen } from "./components/ConsentScreen";
import { CONSENT_KEY, type ConsentChoice, type ConsentState, type LocalConsentClient } from "./lib/consent";
import type { DiagnosticOutcome, DiagnosticStage, SelfieCheckDebugReport } from "./lib/selfie-check-debug-report-schema";
import { createSelfieCheckDiagnostics, type SelfieCheckDiagnosticAttempt } from "./lib/selfie-check-debug-report";

/** Hides shared chrome while the full-screen camera is open. */
export const CaptureScreenContext = createContext<(active: boolean) => void>(() => {});

/** The request flow can reserve the full card for proof progress and completion. */
export const RequestControlsContext = createContext<(hidden: boolean) => void>(() => {});

const SelfieCheckDiagnosticsContext = createContext<ReturnType<typeof createSelfieCheckDiagnostics> | null>(null);

/**
 * The failure reports of one Selfie Check flow in `environment`; without one, no attempt starts.
 * At most one attempt is active at a time. `finish` and `current` keep their identity, so an effect
 * that ends the attempt on unmount does not re-run when the environment changes.
 */
export function useSelfieCheckDiagnosticFlow(environment: SelfieCheckDebugReport["metadata"]["environment"] | undefined) {
  const diagnostics = use(SelfieCheckDiagnosticsContext);
  const active = useRef<SelfieCheckDiagnosticAttempt | undefined>(undefined);
  /** Starts a new attempt at `stage`. */
  const begin = useMemo(() => {
    const start = environment ? diagnostics?.forFlow(environment) : undefined;
    return (stage: DiagnosticStage) => (active.current = start?.(stage));
  }, [diagnostics, environment]);
  /** Moves the active attempt to `stage`, or starts one there when none is active. */
  const enter = useCallback((stage: DiagnosticStage) => {
    const attempt = active.current;
    if (!attempt || attempt.finished) return begin(stage);
    attempt.enter(stage);
    return attempt;
  }, [begin]);
  /** Ends the active attempt; only an `outcome` is reported. */
  const finish = useCallback((outcome?: DiagnosticOutcome) => active.current?.finish(outcome), []);
  const current = useCallback(() => active.current, []);
  return { begin, enter, finish, current };
}

/** Chrome and cookie consent around every route. */
export function AppShell({ consent }: { consent: LocalConsentClient }) {
  const [requestControlsHidden, setRequestControlsHidden] = useState(false);
  const [captureActive, setCaptureActive] = useState(false);
  // null until the stored choice is read; analytics stays off unless the state is "granted".
  const [consentState, setConsentState] = useState<ConsentState | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const [consentBusy, setConsentBusy] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  // Reports and their id gate on the same consent client: this state in memory, the seed in storage.
  const [diagnostics] = useState(() => createSelfieCheckDiagnostics(consent));

  useEffect(() => {
    let active = true;
    // Unreadable storage shows the choice again rather than assuming one.
    const applyConsent = (state: ConsentState) => {
      if (!active) return;
      diagnostics.setConsent(state);
      setConsentState(state);
    };
    void consent.read().then(applyConsent, () => applyConsent("unset"));
    // A choice made in another tab applies here too; a denial there stops reports already in flight.
    const changed = (event: StorageEvent) => {
      if (event.key !== CONSENT_KEY && event.key !== null) return;
      try {
        applyConsent(consent.current());
      } catch {
        applyConsent("unset");
      }
    };
    window.addEventListener("storage", changed);
    return () => { active = false; window.removeEventListener("storage", changed); };
  }, [consent, diagnostics]);

  const chooseConsent = async (choice: ConsentChoice) => {
    if (consentBusy) return;
    if (choice === "denied") diagnostics.setConsent(choice);
    setConsentBusy(true); setConsentError(null);
    try {
      const saved = await consent.save(choice);
      diagnostics.setConsent(saved);
      setConsentState(saved);
      setConsentOpen(false);
    } catch {
      setConsentError("Your choice couldn’t be saved. Try again.");
    } finally {
      setConsentBusy(false);
    }
  };

  // A first visit (no recorded choice) sees the consent screen before anything else. The page
  // stays mounted but hidden behind it, so a request link keeps validating and is ready once
  // the user chooses.
  const consentScreen = consentState === "unset" || consentOpen;

  const onCookieSettings = consentState !== null && consentState !== "unset" && !consentOpen
    ? () => { setConsentError(null); setConsentOpen(true); }
    : undefined;

  return <AppLayout onCookieSettings={onCookieSettings} hideControls={requestControlsHidden || captureActive}>
    {consentState !== null && consentScreen && <ConsentScreen busy={consentBusy} error={consentError} onChoose={choice => void chooseConsent(choice)} />}
    <div className="contents" hidden={consentState === null || consentScreen}>
      <SelfieCheckDiagnosticsContext value={diagnostics}>
        <RequestControlsContext value={setRequestControlsHidden}><CaptureScreenContext value={setCaptureActive}><Outlet /></CaptureScreenContext></RequestControlsContext>
      </SelfieCheckDiagnosticsContext>
    </div>
  </AppLayout>;
}
