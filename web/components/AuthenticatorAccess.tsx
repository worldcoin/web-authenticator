import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useSelfieCheckDiagnosticFlow } from "../AppShell";
import { abortable, onAbort } from "../lib/async";
import { currentProtocolEnvironment } from "../lib/environment";
import { createPoseGuardEnrollment, holdingBusy, selfieIssuer, type RunPoseGuard } from "../lib/poseguard/enrollment";
import type { ProtocolEnvironment } from "../../config/environment";
import { hasSavedWallet, type WalletOpenMode } from "../lib/wallet-session";
import { WalletTakenOverError, walletOpenErrorMessage } from "../lib/wallet-errors";
import type { CredentialMetadata, WalletKit } from "../lib/walletkit";
import { AccessOptions } from "./AccessOptions";
import { CredentialsPanel } from "./CredentialsPanel";

const SelfieCheck = lazy(() => import("./SelfieCheck"));

export function AuthenticatorAccess({ onOpen, onSignedIn }: {
  onOpen: (signal: AbortSignal, progress: (message: string) => void, mode?: WalletOpenMode) => Promise<WalletKit>;
  onSignedIn: () => void;
}) {
  const [saved, setSaved] = useState(hasSavedWallet);
  const [records, setRecords] = useState<CredentialMetadata[] | null>(null);
  // Kept while the wallet is open, so reopening the camera resumes a capture that was already submitted.
  const [enrollment, setEnrollment] = useState<{ enroll: RunPoseGuard; environment: ProtocolEnvironment } | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  // Another tab took the wallet, which stopped it here.
  const [handedOff, setHandedOff] = useState(false);
  const wallet = useRef<{ kit: WalletKit; closed: AbortController } | null>(null);
  const operation = useRef<AbortController | null>(null);
  const { enter: enterDiagnostic, finish: finishDiagnostic } = useSelfieCheckDiagnosticFlow(enrollment?.environment);
  useEffect(() => {
    const stop = () => { finishDiagnostic(); operation.current?.abort(); closeWallet(wallet); };
    const leave = () => { finishDiagnostic({ type: "interrupted", reason: "page_left" }); stop(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", restore);
    return () => { stop(); window.removeEventListener("pagehide", leave); window.removeEventListener("pageshow", restore); };
  }, [finishDiagnostic]);
  const lock = () => { finishDiagnostic(); closeWallet(wallet); setEnrollment(null); setRecords(null); setError(undefined); setSaved(hasSavedWallet()); };
  const startAccess = async (mode: "open" | "create") => {
    if (operation.current) return;
    const controller = new AbortController(); operation.current = controller;
    setError(undefined); setHandedOff(false);
    setProgress(mode === "create" ? "Create your passkey to continue." : "Use your passkey to sign in.");
    try {
      const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(310_000)]);
      const current = await abortable(onOpen(deadline, () => { if (!deadline.aborted && operation.current === controller) setProgress("Opening your authenticator…"); }, mode).then(value => {
        if (deadline.aborted) { value.terminate(); deadline.throwIfAborted(); }
        const opened = wallet.current = { kit: value, closed: new AbortController() };
        onAbort(value.takenOver, () => {
          if (wallet.current !== opened) return;
          finishDiagnostic();
          // The aborted operation skips its own cleanup, so reset its progress here.
          operation.current?.abort(); operation.current = null;
          closeWallet(wallet);
          setEnrolling(false); setEnrollment(null); setRecords(null); setProgress(null);
          setError(undefined); setHandedOff(true); setSaved(hasSavedWallet());
        });
        return value;
      }), deadline);
      setProgress("Loading your credentials…");
      const credentials = await abortable(current.listCredentials(), AbortSignal.any([deadline, AbortSignal.timeout(10_000)]));
      deadline.throwIfAborted(); setRecords(credentials); onSignedIn();
    } catch (cause) {
      closeWallet(wallet);
      if (cause instanceof WalletTakenOverError) setHandedOff(true);
      else if (!controller.signal.aborted) setError(walletOpenErrorMessage(cause));
    } finally {
      if (operation.current === controller) operation.current = null;
      if (!controller.signal.aborted) { setProgress(null); setSaved(hasSavedWallet()); }
    }
  };
  const setUpSelfieCheck = () => {
    const issuer = selfieIssuer();
    if (!wallet.current || !issuer) return;
    if (!enrollment) {
      const { kit, closed } = wallet.current;
      const enroll = createPoseGuardEnrollment(kit, issuer, closed.signal);
      // Another tab is refused while a capture or issuance runs here, or a submission is unresolved.
      setEnrollment({ environment: currentProtocolEnvironment(), enroll: holdingBusy(enroll, () => kit.holdBusy(), async signal => {
        finishDiagnostic();
        // The credential is saved either way; leaving the camera loads the list again.
        await refreshCredentials(AbortSignal.any([signal, closed.signal])).catch(() => signal.throwIfAborted());
      }, closed.signal) });
    }
    setEnrolling(true);
  };
  const leaveSelfieCheck = () => {
    // Only an attempt still running is cancelled; a finished one has already reported.
    finishDiagnostic({ type: "cancelled", reason: "user_cancelled" });
    setEnrolling(false);
    const closed = wallet.current?.closed.signal;
    if (!closed) return;
    refreshCredentials(closed).catch(() => {
      if (!closed.aborted) setError("Your credentials could not be loaded. Lock the authenticator and sign in again.");
    });
  };
  const beginCaptureDiagnostic = () => enterDiagnostic("capture");
  const refreshCredentials = async (signal: AbortSignal) => {
    if (!wallet.current) return;
    setRecords(await abortable(wallet.current.kit.listCredentials(), AbortSignal.any([signal, AbortSignal.timeout(10_000)])));
    setError(undefined);
  };

  if (enrolling && enrollment) return <Suspense fallback={<p className="sr-only" role="status">Opening Proof of Presence…</p>}>
    <SelfieCheck onClose={leaveSelfieCheck} backLabel="Back to authenticator" enroll={enrollment.enroll} onReturn={leaveSelfieCheck}
      beginDiagnosticAttempt={beginCaptureDiagnostic} />
  </Suspense>;

  return <article className="flex min-h-full flex-col p-6 text-foreground-primary min-[600px]:p-10">
    {records
      ? <CredentialsPanel records={records} onSetUpSelfieCheck={selfieIssuer() ? setUpSelfieCheck : undefined} onLock={lock} />
      : <AccessOptions saved={saved} progress={progress} onOpen={startAccess} />}
    {handedOff && !records && <p className="mt-4 rounded-lg bg-background-secondary p-3 text-b2 text-foreground-primary" role="status"><strong className="font-medium">Continued in another tab.</strong> Your authenticator opened in another tab, so it was locked here. Sign in again to use it in this tab.</p>}
    {error && <p className="mt-4 rounded-lg bg-status-error-background p-3 text-b2 text-status-error" role="alert">{error}</p>}
  </article>;
}

function closeWallet(wallet: { current: { kit: WalletKit; closed: AbortController } | null }) {
  wallet.current?.closed.abort();
  wallet.current?.kit.terminate();
  wallet.current = null;
}
