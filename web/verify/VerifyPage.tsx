import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { routeRequest, type RequestRoute } from "../lib/request-router";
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
  const [incoming, setIncoming] = useState<RequestRoute | null>(null);
  const [status, setStatus] = useState<"routing" | "verifying" | "loaded" | "invalid" | "expired">("routing");
  const source = useRef<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    source.current ??= window.location.href;
    const url = new URL(source.current);
    // Keep the response capability in memory; remove the bridge key from browser history immediately.
    // Through the router's history so its location state drops the key too.
    if (url.searchParams.has("k")) history.replace(window.location.pathname);
    void services.load(source.current, controller.signal, () => setStatus("verifying")).then(request => {
      if (!controller.signal.aborted) { source.current = null; setIncoming(request); setStatus("loaded"); }
    }).catch(cause => {
      if (!controller.signal.aborted) {
        source.current = null;
        setStatus(cause instanceof RequestExpiredError ? "expired" : "invalid");
      }
    });
    const stop = () => controller.abort();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", restore);
    return () => { stop(); window.removeEventListener("pagehide", stop); window.removeEventListener("pageshow", restore); };
  }, [services, history]);

  useEffect(() => {
    if (incoming?.type !== "wld") return;
    const timer = setTimeout(() => setStatus("expired"), Math.max(0, incoming.proof.expires_at * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [incoming]);

  if (status === "routing") return null;
  if (incoming?.type === "deepface") return <div className={requestFrame}>
    <RequestProblem state="unsupported"
      reason="Return to the requesting app and use World App for DeepFace verification." />
  </div>;

  return <PublicRequestFlow incoming={incoming} loading={status === "verifying"} failed={status === "invalid"} expired={status === "expired"}
    onUnlock={services.unlock} onDispose={() => { setIncoming(null); source.current = null; }}
    />;
}
