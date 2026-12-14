import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { routeRequest, type IncomingRequest } from "../lib/request-router";
import { requestFrame } from "../components/styles";
import { RequestProblem } from "./RequestIntro";
import { RequestExpiredError } from "../lib/proof-request";
import { openAuthenticator, openRequestWallet } from "../lib/wallet-session";
import { PublicRequestFlow } from "./PublicRequestFlow";

export const defaultServices = { open: openAuthenticator, load: routeRequest, unlock: openRequestWallet };
export type Services = typeof defaultServices;

/** Where request links open: loads and validates the request in the URL, then runs the flow. */
export function VerifyPage({ services }: { services: Services }) {
  const { history } = useRouter();
  const [incoming, setIncoming] = useState<IncomingRequest | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [expired, setExpired] = useState(false);
  const [loadExpired, setLoadExpired] = useState(false);
  const source = useRef<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    source.current ??= window.location.href;
    const url = new URL(source.current);
    // Keep the response capability in memory; remove the bridge key from browser history immediately.
    // Through the router's history so its location state drops the key too.
    if (url.searchParams.has("k")) history.replace(window.location.pathname);
    void services.load(source.current, controller.signal, () => {}).then(request => {
      if (!controller.signal.aborted) { source.current = null; setIncoming(request); setLoading(false); }
    }).catch(cause => {
      if (!controller.signal.aborted) {
        source.current = null;
        setLoadExpired(cause instanceof RequestExpiredError);
        setLoadFailed(true);
        setLoading(false);
      }
    });
    const stop = () => controller.abort();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", restore);
    return () => { stop(); window.removeEventListener("pagehide", stop); window.removeEventListener("pageshow", restore); };
  }, [services, history]);

  useEffect(() => {
    if (!incoming) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, incoming.proof.expires_at * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [incoming]);

  if (incoming?.type === "deepface") return <div className={requestFrame}>
    <RequestProblem state={expired ? "expired" : "unsupported"}
      reason="DeepFace verification is not yet available here. Return to the app to start again." />
  </div>;

  return <PublicRequestFlow incoming={incoming} loading={loading} failed={loadFailed} expired={loadExpired || expired}
    onUnlock={services.unlock} onDispose={() => { setIncoming(null); source.current = null; }}
    />;
}
