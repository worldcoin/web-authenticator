import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AuthenticatorAppV1 } from "../App";
import { signedRequest } from "../../tests/integration/fixtures/request";
import { ENVIRONMENTS } from "../../config/environment";
import { SelfieCheckDebugReportSchema, type SelfieCheckDebugReport } from "../lib/selfie-check-debug-report-schema";
import type { IncomingRequest } from "../lib/incoming-request";
import type { WalletKit, CredentialMetadata } from "../lib/walletkit";
import { RequestExpiredError } from "../lib/proof-request";
import { WalletBusyElsewhereError, WalletOpenError } from "../lib/wallet-errors";
import { CONSENT_KEY, CONSENT_VERSION, createConsentClient, type ConsentState, type LocalConsentClient } from "../lib/consent";
import type { RequestWalletSession } from "../lib/wallet-session";
import * as poseGuard from "../lib/poseguard/enrollment";
import * as diagnostics from "../lib/selfie-check-debug-report";
import { debugReportId, TELEMETRY_SEEDS_KEY } from "../lib/telemetry-seeds";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost:4173/" }));
/** A fake enrollment; `unresolved` is whether the issuer may hold a capture it has not issued yet. */
const fakeEnrollment = (run: poseGuard.RunPoseGuard, unresolved = () => false): poseGuard.PoseGuardEnrollment =>
  Object.assign(run, { hasUnresolvedSubmission: unresolved });
// Most tests are about other flows: consent is already decided, so the consent screen never renders.
const decidedConsent: LocalConsentClient = { current: () => "denied", read: async () => "denied", save: async choice => choice };
const grantedConsent: LocalConsentClient = { current: () => "granted", read: async () => "granted", save: async choice => choice };
afterAll(() => GlobalRegistrator.unregister());
/** Collects the reports the app files instead of uploading them; `upload` runs after each is collected. */
function collectReports(upload: () => void = () => {}) {
  const reports: SelfieCheckDebugReport[] = [];
  const createDiagnostics = diagnostics.createSelfieCheckDiagnostics;
  const reporter = spyOn(diagnostics, "createSelfieCheckDiagnostics").mockImplementation((consent, reportId) =>
    createDiagnostics(consent, reportId, () => async report => { reports.push(SelfieCheckDebugReportSchema.parse(report)); upload(); }));
  const summary = () => reports.map(({ metadata: { stage, outcome } }) => ({ stage, outcome }));
  return { reports, summary, restore: () => reporter.mockRestore() };
}
// Request flows live at /verify; the landing and authenticator tests visit their own paths.
const visit = (path: string) => window.history.replaceState(null, "", path);
beforeEach(() => visit("/verify"));
afterEach(() => { cleanup(); visit("/"); });

async function fixture(schema: number, available = false) {
  const { payload } = await signedRequest(schema);
  const credential = { credentialId: 1n, issuerSchemaId: BigInt(schema), isExpired: false, expiresAt: BigInt(Math.floor(Date.now()/1000)+3600), genesisIssuedAt: 0n } as CredentialMetadata;
  let records = available ? [credential] : [];
  const calls = { unlocked: 0, prove: 0, deliver: [] as string[], failDelivery: false, listed: 0, deleted: [] as bigint[], failDelete: false, terminated: 0, busy: 0, idle: 0 };
  const incoming: IncomingRequest = {
    proof: payload.proof_request, label: "rp_1", environment: payload.environment,
    validate: async () => {}, cancel: async () => {},
    deliver: async proof => { calls.deliver.push(proof); if (calls.failDelivery) throw new Error("Transport unavailable"); },
  };
  const wallet = {
    listCredentials: async () => { calls.listed++; return records; },
    deleteCredential: async (id: bigint) => { calls.deleted.push(id); if (calls.failDelete) throw new Error("private worker error"); records = records.filter(record => record.credentialId !== id); },
    generateProof: async () => { calls.prove++; return JSON.stringify({ id: "test-request", responses: [{}] }); },
    terminate: () => { calls.terminated++; },
    holdBusy: async () => { calls.busy++; return () => { calls.idle++; }; },
  } as unknown as WalletKit;
  // Aborting it is another tab taking the wallet.
  const takeover = new AbortController();
  Object.defineProperty(wallet, "takenOver", { value: takeover.signal });
  const services = {
    load: async (): Promise<IncomingRequest | null> => incoming,
    open: async () => wallet,
    unlock: async (): Promise<RequestWalletSession> => { calls.unlocked++; return session({ wallet }); },
  };
  function session(ready: { wallet: WalletKit } | { error: unknown }): RequestWalletSession {
    return { ready: Promise.resolve(ready), takenOver: takeover.signal, holdBusy: async () => () => {}, dispose: () => wallet.terminate() };
  }
  /** What a completed enrollment leaves in the wallet. */
  const issue = () => { records = [credential]; };
  return { services, calls, incoming, wallet, issue, takeover, session };
}
test("unsupported presence requirements stop before passkey setup", async () => {
  const f = await fixture(11); f.incoming.unsupportedReason = "User presence is not implemented.";
  const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
  expect(await view.findByText("User presence is not implemented.")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Create or unlock with passkey" })).toBeNull();
  expect(view.queryByRole("button", { name: "Start check" })).toBeNull();
});

test("request intro names the RP only after validation, then starts the check", async () => {
  const f = await fixture(11); let opened = 0; let resolve!: (request: IncomingRequest) => void;
  f.services.load = () => new Promise(done => { resolve = done; });
  const open = f.services.open; f.services.open = async (...args) => { opened++; return open(...args); };
  window.history.replaceState(null, "", "/verify?t=wld&i=550e8400-e29b-41d4-a716-446655440000&k=a2V5");
  const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
  // Load is pending: the RP is unverified, so it is not shown and the check cannot start.
  await view.findByRole("heading", { name: "Request from an app" });
  expect(window.location.search).toBe("");
  expect(view.queryByText("rp_1")).toBeNull();
  expect((view.getByRole("button", { name: "Verifying request…" }) as HTMLButtonElement).disabled).toBe(true);
  resolve(f.incoming);
  expect(await view.findByRole("heading", { name: "Request from rp_1" })).toBeTruthy();
  expect(view.getByRole("heading", { name: "App will receive" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Continue" }));
  expect(await view.findByRole("region", { name: "Selfie capture" })).toBeTruthy();
  expect(opened).toBe(0);
  expect(f.calls.unlocked).toBe(1);
});
for (const [name, failure, title] of [
  ["expired", new RequestExpiredError("expired"), "This request has expired"],
  ["invalid", new Error("The RP request signature is invalid."), "This request can’t be verified"],
] as const) {
  test(`${name} requests end on the intro with no way to continue`, async () => {
    const f = await fixture(1); f.services.load = async () => { throw failure; };
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    expect(await view.findByRole("heading", { name: title })).toBeTruthy();
    expect(view.getByText("Close this tab and return to the app to start again.")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Start check" })).toBeNull();
    expect(view.queryByRole("button", { name: "Create or unlock with passkey" })).toBeNull();
    expect(view.queryByText(failure.message)).toBeNull();
  });
}
test("a request that expires on the intro stops offering the check", async () => {
  const f = await fixture(11);
  f.incoming.proof.expires_at = Math.ceil(Date.now() / 1000) + 1;
  f.incoming.returnUrl = "https://rp.example/done";
  const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
  expect(await view.findByRole("button", { name: "Continue" })).toBeTruthy();
  expect(await view.findByRole("heading", { name: "This request has expired" }, { timeout: 3000 })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Continue" })).toBeNull();
  expect(view.getByRole("link", { name: "Return to the app" }).getAttribute("href")).toBe("https://rp.example/done");
});

test("a first visit sees the consent screen before the home page, and the choice can be reopened", async () => {
  visit("/");
  const f = await fixture(1); f.services.load = async () => null;
  const saved: string[] = [];
  let state: "granted" | "denied" | "unset" = "unset";
  const consent: LocalConsentClient = { current: () => state, read: async () => state, save: async choice => { saved.push(choice); state = choice; return choice; } };
  const view = render(<AuthenticatorAppV1 services={f.services} consent={consent} />);
  expect(await view.findByRole("heading", { name: "Help improve World ID" })).toBeTruthy();
  expect(view.getByText(/Never photos, face data, or account identifiers/)).toBeTruthy();
  expect(view.queryByRole("heading", { name: "Sign in to World ID" })).toBeNull();
  expect(view.queryByRole("switch", { name: "Dev mode" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Accept" }));
  expect(await view.findByRole("heading", { name: "Sign in to World ID" })).toBeTruthy();
  expect(saved).toEqual(["granted"]);
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  fireEvent.click(view.getByRole("button", { name: "Cookie settings" }));
  fireEvent.click(await view.findByRole("button", { name: "Decline" }));
  expect(await view.findByRole("heading", { name: "Sign in to World ID" })).toBeTruthy();
  expect(saved).toEqual(["granted", "denied"]);
});

test("a request link waits behind consent, then shows the request before unlocking", async () => {
  const f = await fixture(11);
  const consent: LocalConsentClient = { current: () => "unset", read: async () => "unset", save: async choice => choice };
  const view = render(<AuthenticatorAppV1 services={f.services} consent={consent} />);
  expect(await view.findByRole("heading", { name: "Help improve World ID" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Continue" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Decline" }));
  // The cookie choice only dismisses the cookie screen; the user still sees who is asking.
  expect(await view.findByRole("heading", { name: /^Request from / })).toBeTruthy();
  expect(f.calls.unlocked).toBe(0);
  fireEvent.click(await view.findByRole("button", { name: "Continue" }));
  expect(await view.findByRole("region", { name: "Selfie capture" })).toBeTruthy();
  expect(f.calls.unlocked).toBe(1);
});

test("a failed consent save keeps the consent screen with an error", async () => {
  const f = await fixture(1); f.services.load = async () => null;
  const consent: LocalConsentClient = { current: () => "unset", read: async () => "unset", save: async () => { throw new Error("offline"); } };
  const view = render(<AuthenticatorAppV1 services={f.services} consent={consent} />);
  fireEvent.click(await view.findByRole("button", { name: "Accept" }));
  expect(await view.findByText("Your choice couldn’t be saved. Try again.")).toBeTruthy();
  expect(view.getByRole("heading", { name: "Help improve World ID" })).toBeTruthy();
});

test("unreadable consent storage asks again rather than assuming a choice", async () => {
  const f = await fixture(1); f.services.load = async () => null;
  const offline = (): never => { throw new Error("offline"); };
  const consent: LocalConsentClient = { current: offline, read: async () => offline(), save: async choice => choice };
  const view = render(<AuthenticatorAppV1 services={f.services} consent={consent} />);
  expect(await view.findByRole("heading", { name: "Help improve World ID" })).toBeTruthy();
});

test("a request the wallet cannot answer enrolls a Selfie Check, then proves and delivers", async () => {
  const f = await fixture(11);
  f.incoming.returnUrl = "https://rp.example/done";
  let finishDelivery!: () => void;
  const delivery = new Promise<void>(resolve => { finishDelivery = resolve; });
  const deliver = f.incoming.deliver;
  f.incoming.deliver = async (...args) => {
    await deliver(...args);
    await delivery;
  };
  const issuer = poseGuard.selfieIssuer("staging")!;
  let update!: Parameters<poseGuard.RunPoseGuard>[2];
  let finish!: (result: poseGuard.PoseGuardOutcome) => void;
  const outcome = new Promise<poseGuard.PoseGuardOutcome>(resolve => { finish = resolve; });
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async (_video, _signal, report) => {
    update = report;
    update({ phase: "framing", title: "Look straight", hint: "", progress: 0, cameraReady: true, target: null, poseStep: { index: 1, total: 4 } });
    return outcome;
  }));
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    expect(await view.findByRole("heading", { name: "Request from rp_1" })).toBeTruthy();
    expect(f.calls.unlocked).toBe(0);
    fireEvent.click(view.getByRole("button", { name: "Continue" }));
    // Live guidance is a pill over the camera: no text above it, no step count, no icon while framing the centre.
    // The pill first shows the camera starting; the enrollment's first report replaces it.
    await waitFor(() => expect(view.getByTestId("selfie-guidance-pill").textContent).toBe("Look straight"));
    expect(view.getByTestId("selfie-guidance-pill").querySelector("svg")).toBeNull();
    expect(view.queryByRole("heading", { name: "Look straight" })).toBeNull();
    expect(view.queryByText(/Step \d of \d/)).toBeNull();
    expect(view.queryByTestId("pose-target-indicator")).toBeNull();
    expect(f.calls.unlocked).toBe(1);

    // Holding the centre is guidance, not loading: no spinner once the targets have arrived.
    act(() => update({ phase: "holding", title: "Hold steady", hint: "", progress: 0.12, cameraReady: true, target: null, poseStep: { index: 1, total: 4 } }));
    expect(view.getByTestId("selfie-guidance-pill").textContent).toBe("Hold steady");
    expect(view.getByTestId("selfie-guidance-pill").querySelector("svg")).toBeNull();
    act(() => {
      update({ phase: "captured", title: "Hold steady", hint: "", progress: 0.25,
        cameraReady: true, target: null, poseStep: { index: 1, total: 4 } });
      update({ phase: "framing", title: "Turn left", hint: "", progress: 0.25, cameraReady: true,
        target: { pitch: 0, yaw: 30 }, poseStep: { index: 2, total: 4 } });
    });
    // Nothing marks the moment a frame is taken.
    expect(view.queryByTestId("pose-capture-confirmation")).toBeNull();
    // The ring fills smoothly; the dots under the left bumper are left out so it sits on clean ring.
    const ring = view.getByTestId("selfie-design-ring");
    expect(ring.querySelectorAll('[data-filled="true"]')).toHaveLength(16);
    expect(ring.querySelectorAll("circle").length).toBeLessThan(64);
    // The pill's arrow points the same way as the bumper.
    expect(view.getByTestId("selfie-guidance-pill").textContent).toBe("Turn left");
    expect(view.getByTestId("guidance-arrow").style.transform).toBe("rotate(270deg)");
    // A left turn puts the bumper and chevron at 270° on the ring; the bumper goes solid while the user holds.
    const indicator = view.getByTestId("pose-target-indicator");
    expect(indicator.dataset).toMatchObject({ angle: "270", aligned: "false" });
    expect(indicator.querySelector("path")!.getAttribute("stroke")).toContain("var(--color-accent-blue) 22%");
    expect(indicator.querySelectorAll("path")[1]!.getAttribute("transform")).toMatch(/rotate\(270\.0\)$/);
    act(() => update({ phase: "holding", title: "Turn left", hint: "", progress: 0.3, cameraReady: true,
      target: { pitch: 0, yaw: 30 }, poseStep: { index: 2, total: 4 } }));
    expect(view.getByTestId("pose-target-indicator").dataset.aligned).toBe("true");
    expect(view.getByTestId("pose-target-indicator").querySelector("path")!.getAttribute("stroke")).toBe("currentColor");
    expect(view.queryByRole("heading", { name: "PoseGuard captures accepted" })).toBeNull();

    // Processing replaces the live preview and starts the presence badge.
    act(() => update({ phase: "checking", title: "Processing liveness", hint: "This might take a few seconds", progress: 1, cameraReady: false }));
    expect(view.getByRole("heading", { name: "Processing liveness" })).toBeTruthy();
    expect(view.getByText("This might take a few seconds")).toBeTruthy();
    const badge = view.getByTestId("presence-badge");
    expect(badge.dataset.result).toBe("pending");
    expect(view.queryByTestId("selfie-guidance-pill")).toBeNull();
    expect(view.getByTestId("selfie-camera-stage").classList.contains("hidden")).toBe(true);

    f.issue();
    finish("completed");
    // One badge spans enrollment and proof delivery, and success waits for delivery.
    expect(await view.findByRole("heading", { name: "Credential received" })).toBeTruthy();
    expect(view.getByTestId("presence-badge")).toBe(badge);
    expect(view.queryByTestId("all-set")).toBeNull();
    finishDelivery();
    const allSet = await view.findByTestId("all-set", undefined, { timeout: 3_000 });
    expect(view.getByRole("heading", { name: "You’re all set" })).toBeTruthy();
    expect([...allSet.querySelectorAll("a")].map(link => link.getAttribute("href"))).toContain("https://rp.example/done");
    expect(enrollment).toHaveBeenCalledTimes(1);
    expect(enrollment.mock.calls[0]![1]).toEqual(issuer);
    expect(f.calls.deliver).toEqual([JSON.stringify({ id: "test-request", responses: [{}] })]);
    expect(f.calls.terminated).toBe(1);
  } finally {
    finishDelivery();
    enrollment.mockRestore();
  }
});

test("an environment issues Selfie Checks only when its configuration names an issuer", () => {
  expect(poseGuard.selfieIssuer("staging")).toEqual({
    policy: ENVIRONMENTS.staging.selfieEnrollment!, endpoint: "https://app.stage.face.worldcoin.org/api/v2/identity",
  });
  expect(ENVIRONMENTS.production.selfieEnrollment).toBeNull();
  expect(poseGuard.selfieIssuer("production")).toBeUndefined();
});

test.each(["saved", "replayed", "undelivered", "no issuer", "ineligible", "wallet failure"] as const)("a request answered without the camera: %s", async outcome => {
  const f = await fixture(11, outcome === "saved" || outcome === "replayed" || outcome === "undelivered");
  f.incoming.returnUrl = "https://rp.example/done";
  let declined = 0;
  f.incoming.cancel = async () => { declined++; };
  if (outcome === "replayed") {
    f.wallet.generateProof = async () => { throw Object.assign(new Error("nullifier_replay"), { name: "WalletKitError", code: "NullifierReplay" }); };
  }
  if (outcome === "undelivered") f.calls.failDelivery = true;
  // A Selfie credential outside the request's date bounds cannot be replaced by enrolling again.
  if (outcome === "ineligible") f.wallet.listCredentials = async () => [{ credentialId: 2n, issuerSchemaId: 11n, isExpired: false, expiresAt: 1n, genesisIssuedAt: 0n } as CredentialMetadata];
  if (outcome === "wallet failure") {
    f.services.unlock = async () => f.session({ error: new WalletOpenError("Registration is unavailable.") });
  }
  const issuer = spyOn(poseGuard, "selfieIssuer");
  if (outcome === "no issuer") issuer.mockReturnValue(undefined);
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment");
  const reporter = collectReports();
  // A failed attempt reports where it ended; a completed or declined one sends nothing.
  const expectedReport = ({
    saved: undefined, "no issuer": undefined, ineligible: undefined,
    replayed: { stage: "proof_generate", outcome: { type: "rejected", reason: "nullifier_replay" } },
    undelivered: { stage: "proof_generate", outcome: { type: "failed", reason: "operation_failed" } },
    "wallet failure": { stage: "wallet_ready", outcome: { type: "failed", reason: "operation_failed" } },
  } satisfies Record<typeof outcome, Pick<SelfieCheckDebugReport["metadata"], "stage" | "outcome"> | undefined>)[outcome];
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={grantedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Continue" }));
    if (outcome === "saved") {
      const allSet = await view.findByTestId("all-set", undefined, { timeout: 3_000 });
      expect([...allSet.querySelectorAll("a")].map(link => link.getAttribute("href"))).toContain("https://rp.example/done");
      expect(f.calls.deliver).toEqual([JSON.stringify({ id: "test-request", responses: [{}] })]);
    } else if (outcome === "replayed") {
      expect(await view.findByRole("heading", { name: "Proof already created" })).toBeTruthy();
      expect(f.calls.deliver).toEqual([]);
    } else if (outcome === "undelivered") {
      expect(await view.findByText("Could not send the proof. Try again.")).toBeTruthy();
      expect(view.getByRole("button", { name: "Try again" })).toBeTruthy();
    } else if (outcome === "wallet failure") {
      expect(await view.findByText("Registration is unavailable.")).toBeTruthy();
      expect(view.getByRole("button", { name: "Try again" })).toBeTruthy();
    } else {
      // Nothing can satisfy the request, so the app is told not to wait.
      expect(await view.findByRole("heading", { name: "This check can’t be completed here" })).toBeTruthy();
      expect(view.queryByRole("button", { name: "Try again" })).toBeNull();
      await waitFor(() => expect(declined).toBe(1));
      expect(f.calls.prove).toBe(0);
    }
    expect(enrollment).not.toHaveBeenCalled();
    expect(view.queryByRole("region", { name: "Selfie capture" })).toBeNull();
    expect(f.calls.terminated).toBe(1);
    await waitFor(() => expect(reporter.summary()).toEqual(expectedReport ? [expectedReport] : []));
  } finally {
    issuer.mockRestore();
    enrollment.mockRestore();
    reporter.restore();
  }
});

test("a consented capture failure sends one report and retry succeeds despite an upload failure", async () => {
  const f = await fixture(11);
  f.incoming.returnUrl = "https://rp.example/done";
  const reporter = collectReports(() => { throw new Error("The report collector is unavailable"); });
  const { reports } = reporter;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let attempts = 0;
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async () => {
    if (attempts++ === 0) throw new DOMException("private camera details", "NotAllowedError");
    f.issue();
    return "completed";
  }));
  try {
    let state: ConsentState = "unset";
    const consent: LocalConsentClient = { current: () => state, read: async () => state, save: async choice => (state = choice) };
    const view = render(<AuthenticatorAppV1 services={f.services} consent={consent} />);
    await view.findByRole("heading", { name: "Help improve World ID" });
    fireEvent.click(view.getByRole("button", { name: "Accept" }));
    const proceed = await view.findByRole("button", { name: "Continue" });
    expect(f.calls.unlocked).toBe(0);
    expect(reports).toEqual([]);
    fireEvent.click(proceed);
    const retry = await view.findByRole("button", { name: "Try again" });
    await waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]?.metadata).toMatchObject({ stage: "capture", outcome: { type: "failed", reason: "permission_denied" } });
    expect(reports[0]?.metadata.milestones.map(({ stage }) => stage)).toEqual(["passkey", "wallet_ready", "capture"]);
    // The report is filed under the id of the seed that consent allowed this browser to keep.
    const seed = (JSON.parse(localStorage.getItem(TELEMETRY_SEEDS_KEY)!) as { debugReport: Record<string, string> }).debugReport[11]!;
    expect(reports[0]?.metadata.debugReportId).toBe(await debugReportId(seed));
    expect(JSON.stringify(reports)).not.toContain("private camera details");
    fireEvent.click(retry);
    await view.findByTestId("all-set", undefined, { timeout: 3_000 });
    expect(f.calls.deliver).toHaveLength(1);
    expect(reports).toHaveLength(1);
    expect(f.calls.unlocked).toBe(1);
    expect(warn).toHaveBeenCalledWith("selfie_check_debug_report_failed");
  } finally {
    cleanup();
    localStorage.clear();
    reporter.restore();
    warn.mockRestore();
    enrollment.mockRestore();
  }
});

test.each(["page left", "tab backgrounded", "request expired", "wallet taken over"] as const)("a capture under granted consent that ends because the %s", async ending => {
  const f = await fixture(11);
  // Expires soon after the capture starts; the other cases have the default ten minutes.
  if (ending === "request expired") f.incoming.proof = { ...f.incoming.proof, expires_at: Math.floor(Date.now() / 1000) + 2 };
  const reporter = collectReports();
  let started = false;
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async () => {
    started = true;
    return new Promise(() => {});
  }));
  const expected = ({
    "page left": { type: "interrupted", reason: "page_left" },
    "tab backgrounded": { type: "interrupted", reason: "tab_backgrounded" },
    "request expired": { type: "expired", reason: "request_expired" },
    "wallet taken over": undefined,
  } satisfies Record<typeof ending, SelfieCheckDebugReport["metadata"]["outcome"] | undefined>)[ending];
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={grantedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Continue" }));
    await waitFor(() => expect(started).toBe(true));
    if (ending === "page left") act(() => { window.dispatchEvent(new Event("pagehide")); });
    if (ending === "tab backgrounded") {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(await view.findByText("Your camera is off")).toBeTruthy();
    }
    if (ending === "request expired") expect(await view.findByRole("heading", { name: "This request has expired" }, { timeout: 3_000 })).toBeTruthy();
    if (ending === "wallet taken over") {
      act(() => f.takeover.abort());
      // A handoff is not a failure: the other tab carries on.
      expect(await view.findByRole("heading", { name: "Continued in another tab" })).toBeTruthy();
    }
    await waitFor(() => expect(reporter.summary()).toEqual(expected ? [{ stage: "capture", outcome: expected }] : []));
    if (!expected) {
      await act(() => new Promise(resolve => setTimeout(resolve, 0)));
      expect(reporter.reports).toEqual([]);
    }
  } finally {
    Reflect.deleteProperty(document, "hidden");
    enrollment.mockRestore();
    reporter.restore();
  }
});

test.each(["camera denied", "closed mid-capture", "page left", "completed", "wallet taken over"] as const)("standalone setup under granted consent: %s", async ending => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  visit("/authenticator");
  const f = await fixture(11);
  const reporter = collectReports();
  let started = false;
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async (_video, _signal, update) => {
    started = true;
    if (ending === "camera denied") throw new DOMException("private camera details", "NotAllowedError");
    if (ending === "completed") { f.issue(); return "completed"; }
    update({ phase: "framing", title: "Look straight", hint: "", progress: 0, cameraReady: true, target: null, poseStep: { index: 1, total: 4 } });
    return new Promise(() => {});
  }));
  const expected = ({
    "camera denied": { type: "failed", reason: "permission_denied" },
    "closed mid-capture": { type: "cancelled", reason: "user_cancelled" },
    "page left": { type: "interrupted", reason: "page_left" },
    completed: undefined,
    "wallet taken over": undefined,
  } satisfies Record<typeof ending, SelfieCheckDebugReport["metadata"]["outcome"] | undefined>)[ending];
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={grantedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Sign in with passkey" }));
    fireEvent.click(await view.findByRole("button", { name: "Set up Proof of Presence" }));
    await waitFor(() => expect(started).toBe(true));
    if (ending === "camera denied") expect(await view.findByRole("button", { name: "Try again" })).toBeTruthy();
    if (ending === "closed mid-capture") fireEvent.click(await view.findByRole("button", { name: "Back to authenticator" }));
    if (ending === "page left") act(() => { window.dispatchEvent(new Event("pagehide")); });
    if (ending === "completed") {
      await view.findByTestId("all-set", undefined, { timeout: 3_000 });
      // The completed attempt has ended: leaving now reports nothing either.
      fireEvent.click(view.getByRole("button", { name: "Return to authenticator" }));
      act(() => { window.dispatchEvent(new Event("pagehide")); });
    }
    if (ending === "wallet taken over") {
      await waitFor(() => expect(f.calls.busy).toBe(1));
      act(() => f.takeover.abort());
      expect(await view.findByText("Continued in another tab.")).toBeTruthy();
    }
    await waitFor(() => expect(reporter.summary()).toEqual(expected ? [{ stage: "capture", outcome: expected }] : []));
    if (expected) expect(reporter.reports[0]?.metadata.environment).toBe("staging");
    else {
      await act(() => new Promise(resolve => setTimeout(resolve, 0)));
      expect(reporter.reports).toEqual([]);
    }
  } finally {
    enrollment.mockRestore();
    reporter.restore();
    localStorage.clear();
  }
});

test.each([
  { notified: true, title: "a denial in another tab aborts an upload paused at presign" },
  { notified: false, title: "a denial in another tab stops the PUT even before this tab is notified" },
])("$title", async ({ notified }) => {
  const f = await fixture(11);
  const record = (choice: "granted" | "denied") => localStorage.setItem(CONSENT_KEY, JSON.stringify({ choice, version: CONSENT_VERSION, at: Date.now() }));
  record("granted");
  const presign = Promise.withResolvers<Response>();
  const requests: (RequestInit | undefined)[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(((_input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(init);
    return presign.promise;
  }) as typeof globalThis.fetch);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async () => {
    throw new DOMException("private camera details", "NotAllowedError");
  }));
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={createConsentClient()} />);
    fireEvent.click(await view.findByRole("button", { name: "Continue" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    const [request] = requests;
    expect(localStorage.getItem(TELEMETRY_SEEDS_KEY)).not.toBeNull();

    record("denied");
    if (notified) {
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key: CONSENT_KEY, storageArea: localStorage })); });
      expect(request?.signal?.aborted).toBe(true);
      // Reading the denial deletes the seed the report id came from.
      expect(localStorage.getItem(TELEMETRY_SEEDS_KEY)).toBeNull();
    }
    presign.resolve(new Response(JSON.stringify({
      url: `${ENVIRONMENTS.staging.debugReports!.uploadOrigin}/report.json`, headers: { "If-None-Match": ["*"] },
    })));
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(fetch).toHaveBeenCalledTimes(1);
    // Withdrawn consent is not an upload failure.
    expect(warn).not.toHaveBeenCalledWith("selfie_check_debug_upload_failed", expect.anything());
  } finally {
    fetch.mockRestore();
    warn.mockRestore();
    enrollment.mockRestore();
    localStorage.clear();
  }
});

test("public non-Selfie requests stop before capture or wallet access", async () => {
  const f = await fixture(1);
  const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
  expect(await view.findByRole("heading", { name: "This request isn’t supported here" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Continue" })).toBeNull();
  expect(view.queryByRole("button", { name: /passkey|Approve/ })).toBeNull();
  expect(view.queryByRole("region", { name: "Selfie capture" }) === null).toBe(true);
  expect(f.calls.listed).toBe(0);
});

test("public cancellation closes the request even when the bridge is unavailable", async () => {
  const f = await fixture(11);
  f.incoming.cancel = async () => { throw new Error("offline"); };
  const reporter = collectReports();
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={grantedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Cancel request" }));
    expect(await view.findByRole("heading", { name: "Check cancelled" })).toBeTruthy();
    expect(await view.findByText(/requesting app could not be notified/)).toBeTruthy();
    expect(view.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(f.calls.prove).toBe(0);
    // No Selfie Check attempt ran, so there is nothing to report.
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(reporter.reports).toEqual([]);
  } finally {
    reporter.restore();
  }
});

test("a capture runs as busy, and another tab taking the wallet ends the request without answering the app", async () => {
  const f = await fixture(11);
  let cancelled = 0;
  f.incoming.cancel = async () => { cancelled++; };
  let busy = 0;
  f.services.unlock = async () => ({ ...f.session({ wallet: f.wallet }), holdBusy: async () => { busy++; return () => {}; } });
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(() => new Promise(() => {})));
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Continue" }));
    expect(await view.findByRole("region", { name: "Selfie capture" })).toBeTruthy();
    await waitFor(() => expect(busy).toBe(1));
    act(() => f.takeover.abort());
    expect(await view.findByRole("heading", { name: "Continued in another tab" })).toBeTruthy();
    expect(view.queryByRole("link", { name: "Return to the app" })).toBeNull();
    expect(view.queryByRole("region", { name: "Selfie capture" })).toBeNull();
    expect(cancelled).toBe(0);
    expect(f.calls.deliver).toEqual([]);
    expect(f.calls.terminated).toBe(1);
  } finally { enrollment.mockRestore(); }
});

test("a pending enrollment keeps other tabs out until it resolves", async () => {
  const f = await fixture(11);
  const holds = { taken: 0, released: 0 };
  f.services.unlock = async () => ({ ...f.session({ wallet: f.wallet }), holdBusy: async () => { holds.taken++; return () => { holds.released++; }; } });
  const outcomes: poseGuard.PoseGuardOutcome[] = ["pending", "failed"];
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async () => outcomes.shift()!));
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Continue" }));
    // Only this tab can store the credential of a submitted capture.
    const checkStatus = await view.findByRole("button", { name: "Check status" });
    expect(holds).toEqual({ taken: 1, released: 0 });
    fireEvent.click(checkStatus);
    await waitFor(() => expect(outcomes).toEqual([]));
    await waitFor(() => expect(holds).toEqual({ taken: 1, released: 1 }));
  } finally { enrollment.mockRestore(); }
});

for (const unresolved of [true, false]) {
  test(`a failed attempt ${unresolved ? "keeps" : "releases"} the busy hold when a submitted capture is ${unresolved ? "unresolved" : "resolved"}`, async () => {
    const f = await fixture(11);
    const holds = { taken: 0, released: 0 };
    f.services.unlock = async () => ({ ...f.session({ wallet: f.wallet }), holdBusy: async () => { holds.taken++; return () => { holds.released++; }; } });
    let attempts = 0;
    // The issuer accepted the capture, then its status read failed.
    const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async () => {
      attempts++; throw new Error("Status unavailable");
    }, () => unresolved));
    try {
      const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
      fireEvent.click(await view.findByRole("button", { name: "Continue" }));
      await waitFor(() => expect(attempts).toBe(1));
      await waitFor(() => expect(holds).toEqual({ taken: 1, released: unresolved ? 0 : 1 }));
      // Leaving ends the request and its hold either way.
      fireEvent.click(view.getByRole("button", { name: "Cancel check" }));
      await waitFor(() => expect(f.calls.terminated).toBe(1));
    } finally { enrollment.mockRestore(); }
  });
}

test("another tab taking the wallet while credentials load leaves sign-in available", async () => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  try {
    const f = await fixture(11);
    f.wallet.listCredentials = () => new Promise(() => {});
    visit("/authenticator");
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Sign in with passkey" }));
    expect(await view.findByText("Loading your credentials…")).toBeTruthy();
    act(() => f.takeover.abort());
    expect(await view.findByText("Continued in another tab.")).toBeTruthy();
    expect(view.queryByText("Loading your credentials…")).toBeNull();
    expect(view.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
  } finally { localStorage.clear(); }
});

test("a signed-in authenticator locks and says so when another tab takes the wallet", async () => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(() => new Promise(() => {})));
  try {
    const f = await fixture(11);
    visit("/authenticator");
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Sign in with passkey" }));
    expect(await view.findByText("0 credentials in your authenticator.")).toBeTruthy();
    // Enrolling here keeps other tabs out. Should the wallet still be taken, the camera closes too.
    fireEvent.click(view.getByRole("button", { name: "Set up Proof of Presence" }));
    expect(await view.findByRole("region", { name: "Selfie capture" })).toBeTruthy();
    await waitFor(() => expect(f.calls.busy).toBe(1));
    act(() => f.takeover.abort());
    expect(await view.findByText("Continued in another tab.")).toBeTruthy();
    expect(view.queryByRole("region", { name: "Selfie capture" })).toBeNull();
    expect(view.queryByText("0 credentials in your authenticator.")).toBeNull();
    expect(view.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
    expect(view.queryByRole("alert")).toBeNull();
  } finally { enrollment.mockRestore(); localStorage.clear(); }
});

test("standalone creation opens a passkey wallet, enrolls a Selfie Check and shows it active", async () => {
  localStorage.clear(); visit("/");
  const f = await fixture(11);
  let mode: string | undefined;
  let finish!: (result: poseGuard.PoseGuardOutcome) => void;
  const outcome = new Promise<poseGuard.PoseGuardOutcome>(resolve => { finish = resolve; });
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async (_video, _signal, update) => {
    update({ phase: "checking", title: "Processing liveness", hint: "This might take a few seconds", progress: 1, cameraReady: false });
    return outcome;
  }));
  const view = render(<AuthenticatorAppV1 services={{ ...f.services, open: async (_signal, _progress, selected) => {
    mode = selected;
    localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
    return f.wallet;
  } }} consent={decidedConsent} />);
  try {
    expect((await view.findByRole("button", { name: "Sign in with passkey" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(view.getByRole("button", { name: "Create a World ID" }));
    expect(await view.findByText("0 credentials in your authenticator.")).toBeTruthy();
    expect(mode).toBe("create");
    expect(view.getByRole("heading", { name: "Credentials" })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Set up Proof of Presence" }));
    expect(await view.findByRole("heading", { name: "Processing liveness" })).toBeTruthy();
    expect(enrollment.mock.calls[0]!.slice(0, 2)).toEqual([f.wallet, poseGuard.selfieIssuer("staging")!]);

    // Leaving and reopening continues the same enrollment instead of starting another.
    fireEvent.click(view.getByRole("button", { name: "Back to authenticator" }));
    fireEvent.click(await view.findByRole("button", { name: "Set up Proof of Presence" }));
    expect(await view.findByRole("heading", { name: "Processing liveness" })).toBeTruthy();
    expect(enrollment).toHaveBeenCalledTimes(1);

    f.issue();
    finish("completed");
    await view.findByTestId("all-set", undefined, { timeout: 3_000 });
    // The end screen returns in place: the wallet stays open and lists the new credential.
    fireEvent.click(view.getByRole("button", { name: "Return to authenticator" }));
    expect(await view.findByText("1 credential in your authenticator.")).toBeTruthy();
    expect(view.getByRole("listitem").textContent).toBe("Proof of Presence");
    expect(view.queryByRole("button", { name: "Set up Proof of Presence" })).toBeNull();
    expect(view.queryByRole("region", { name: "Selfie capture" })).toBeNull();
    expect(f.calls.terminated).toBe(0);
  } finally { enrollment.mockRestore(); localStorage.clear(); }
});

test.each([
  { failures: 1, shown: "1 credential in your authenticator." },
  { failures: 2, shown: "Your credentials could not be loaded. Lock the authenticator and sign in again." },
])("a credential list that fails to load $failures time(s) after enrollment still ends all set", async ({ failures: failing, shown }) => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  visit("/");
  const f = await fixture(11);
  const list = f.wallet.listCredentials.bind(f.wallet);
  let failures = 0;
  f.wallet.listCredentials = async () => { if (failures-- > 0) throw new Error("private worker error"); return list(); };
  const enrollment = spyOn(poseGuard, "createPoseGuardEnrollment").mockReturnValue(fakeEnrollment(async (_video, _signal, update) => {
    update({ phase: "checking", title: "Processing liveness", hint: "This might take a few seconds", progress: 1, cameraReady: false });
    return "completed";
  }));
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Sign in with passkey" }));
    await view.findByText("0 credentials in your authenticator.");
    f.issue(); failures = failing;
    fireEvent.click(view.getByRole("button", { name: "Set up Proof of Presence" }));
    await view.findByTestId("all-set", undefined, { timeout: 3_000 });
    fireEvent.click(view.getByRole("button", { name: "Return to authenticator" }));
    // Returning loads the list again; one that still cannot load says so.
    expect(await view.findByText(shown)).toBeTruthy();
    expect(view.queryByText("private worker error")).toBeNull();
    // Locking, which the message asks for, clears it.
    fireEvent.click(view.getByRole("button", { name: "Lock authenticator" }));
    expect(view.queryByRole("alert")).toBeNull();
  } finally { enrollment.mockRestore(); localStorage.clear(); }
});

test("an environment without a Selfie Check issuer does not offer setup", async () => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  visit("/");
  const f = await fixture(11);
  const issuer = spyOn(poseGuard, "selfieIssuer").mockReturnValue(undefined);
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Sign in with passkey" }));
    expect(await view.findByText("0 credentials in your authenticator.")).toBeTruthy();
    expect(view.getByText("No credentials")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Set up Proof of Presence" })).toBeNull();
  } finally { issuer.mockRestore(); localStorage.clear(); }
});

test("saved access requires explicit sign-in and shows credentials without starting camera", async () => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  try {
    const f = await fixture(11);
    f.services.load = async () => null;
    visit("/");
    let opened = 0;
    const open = f.services.open;
    f.services.open = async () => { opened++; return open(); };
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    expect(await view.findByRole("heading", { name: "Sign in to World ID" })).toBeTruthy();
    expect(opened).toBe(0);
    fireEvent.click(view.getByRole("button", { name: "Sign in with passkey" }));
    expect(await view.findByText("0 credentials in your authenticator.")).toBeTruthy();
    expect(opened).toBe(1);
    expect(view.queryByRole("region", { name: "Selfie capture" }) === null).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Lock authenticator" }));
    expect(f.calls.terminated).toBe(1);
    expect(view.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
  } finally { localStorage.clear(); }
});

test("an active Selfie Check does not offer setup", async () => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  try {
    visit("/");
    const f = await fixture(11, true);
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Sign in with passkey" }));
    expect(await view.findByText("1 credential in your authenticator.")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Set up Proof of Presence" })).toBeNull();
  } finally { localStorage.clear(); }
});

for (const mode of ["create", "open"] as const) {
  test(`${mode} shows progress until the wallet and credentials finish loading`, async () => {
    localStorage.clear();
    if (mode === "open") localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
    visit("/");
    const f = await fixture(11);
    let finishOpen!: (wallet: WalletKit) => void;
    let finishList!: (records: CredentialMetadata[]) => void;
    let reportProgress!: (message: string) => void;
    let terminated = 0;
    const wallet = { ...f.wallet, terminate: () => { terminated++; }, listCredentials: () => new Promise<CredentialMetadata[]>(resolve => { finishList = resolve; }) } as WalletKit;
    const view = render(<AuthenticatorAppV1 services={{ ...f.services, open: async (_signal, report) => {
      reportProgress = report;
      return new Promise<WalletKit>(resolve => { finishOpen = resolve; });
    } }} consent={decidedConsent} />);
    try {
      const action = mode === "open" ? "Sign in with passkey" : "Create a World ID";
      const unavailable = mode === "open" ? "Create a World ID" : "Sign in with passkey";
      expect((await view.findByRole("button", { name: unavailable }) as HTMLButtonElement).disabled).toBe(mode === "open");
      fireEvent.click(view.getByRole("button", { name: action }));
      expect(view.getByRole("status").textContent).toContain(mode === "open" ? "Use your passkey" : "Create your passkey");
      expect(view.queryByRole("button", { name: action })).toBeNull();
      expect(view.queryByRole("button", { name: unavailable })).toBeNull();
      act(() => reportProgress("internal registration progress"));
      expect(view.getByRole("status").textContent).toBe("Opening your authenticator…");
      await act(async () => { finishOpen(wallet); });
      expect(await view.findByText("Loading your credentials…")).toBeTruthy();
      await act(async () => { finishList([]); });
      expect(await view.findByText("0 credentials in your authenticator.")).toBeTruthy();
      await waitFor(() => expect(window.location.pathname).toBe("/authenticator"));
      expect(terminated).toBe(0);
      expect(view.getByRole("button", { name: "Lock authenticator" })).toBeTruthy();
      expect(view.queryByRole("status")).toBeNull();
    } finally { localStorage.clear(); }
  });
}

test("failed creation restores actions and offers sign-in when a passkey was saved", async () => {
  localStorage.clear(); visit("/");
  const f = await fixture(11);
  const view = render(<AuthenticatorAppV1 services={{ ...f.services, open: async () => {
    localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
    throw new Error("registration unavailable");
  } }} consent={decidedConsent} />);
  try {
    fireEvent.click(await view.findByRole("button", { name: "Create a World ID" }));
    expect(await view.findByRole("alert")).toBeTruthy();
    expect(window.location.pathname).toBe("/");
    expect(view.queryByRole("status")).toBeNull();
    expect((view.getByRole("button", { name: "Sign in with passkey" }) as HTMLButtonElement).disabled).toBe(false);
    expect((view.getByRole("button", { name: "Create a World ID" }) as HTMLButtonElement).disabled).toBe(true);
  } finally { localStorage.clear(); }
});

for (const [cause, expected] of [
  [new WalletOpenError("Wallet setup is already running in another tab."), "Wallet setup is already running in another tab."],
  [new WalletOpenError("Saved wallet metadata is invalid. Do not clear site data if you need this wallet."), "Saved wallet metadata is invalid. Do not clear site data if you need this wallet."],
  [new Error("private worker error"), "The encrypted wallet could not initialize. Try again."],
  [new WalletBusyElsewhereError(), "Your authenticator is busy with a check in another tab. Finish or cancel it there, then try again."],
  // WalletKit's worker gave up on the vault's file handle: a tab that did not hand the wallet over holds it.
  [Object.assign(new Error("PersistentStorage error: creating sync access handle: NoModificationAllowedError"), { code: "PersistentStorage" }),
    "Your authenticator is still open in another tab or window. Close it, then try again. If no other tab is open, reload this page."],
] as const) {
  test(`wallet errors surface safe recovery guidance: ${expected}`, async () => {
    localStorage.clear(); visit("/");
    const f = await fixture(11);
    const view = render(<AuthenticatorAppV1 services={{ ...f.services, open: async () => { throw cause; } }} consent={decidedConsent} />);
    try {
      fireEvent.click(await view.findByRole("button", { name: "Create a World ID" }));
      expect((await view.findByRole("alert")).textContent).toBe(expected);
      expect(view.queryByText("private worker error")).toBeNull();
    } finally { localStorage.clear(); }
  });
}

test("restoring a cached page reloads after its wallet session is terminated", async () => {
  localStorage.setItem("world-id-wallet-v1", JSON.stringify({ version: 1, credentialId: "ab" }));
  visit("/authenticator");
  const f = await fixture(11);
  const reload = spyOn(window.location, "reload").mockImplementation(() => {});
  try {
    const view = render(<AuthenticatorAppV1 services={f.services} consent={decidedConsent} />);
    fireEvent.click(await view.findByRole("button", { name: "Sign in with passkey" }));
    await view.findByText("0 credentials in your authenticator.");
    fireEvent(window, new Event("pagehide"));
    expect(f.calls.terminated).toBe(1);
    const restored = new Event("pageshow");
    Object.defineProperty(restored, "persisted", { value: true });
    fireEvent(window, restored);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally { reload.mockRestore(); localStorage.clear(); }
});
