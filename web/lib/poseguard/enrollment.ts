import type { SelfieCaptureFailure } from "@worldcoin/walletkit-web";
import {
  ENVIRONMENTS,
  WEB_ENROLLMENT_CHALLENGE_PATH,
  type ProtocolEnvironment,
  type SelfieEnrollmentPolicy,
} from "../../../config/environment";
import { abortable, onAbort, pause } from "../async";
import { currentProtocolEnvironment } from "../environment";
import { EnrollmentCaptureSchema, validateEnrollmentCapture } from "../enrollment-contract";
import { logPoseGuardEvent, logPoseGuardStep } from "../flow-logging";
import {
  assertEnrollmentChallengeLive,
  WEB_ENROLLMENT_CONTEXT,
  ZkpAuthentication,
  type WebChallengeService,
} from "../oxide-web/zkp-authentication";
import { INITIAL_CAPTURE_STATE, type CaptureState } from "../selfie-capture";
import {
  pollEnrollment,
  SignupServiceError,
  submitEnrollment,
  type EnrollmentReceipt,
  type EnrollmentResult,
} from "../signup-service";
import { WalletOpenError } from "../wallet-errors";
import type { WalletKit } from "../walletkit";
import { collectPoseGuardImages, preparePoseGuardCamera } from "./capture";
import { recordCaptureAttempt } from "./diagnostics";
import type { PoseGuardImages } from "./types";

// A new account's leaf reaches the indexer's tree after its database row; about 47 s in total.
const INDEXER_SYNC_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000, 8_000];
const OWNERSHIP_PROOF_TIMEOUT_MS = 30_000;
const CAMERA_START_TIMEOUT_MS = 45_000;
const TEE_CAPTURE_TIMEOUT_MS = 180_000;
// selfie-enrollment's MAX_PACKAGE_BYTES plus the sealed box's ephemeral key and tag.
const SEALED_BOX_OVERHEAD = 32 + 16;
const MAX_ENCRYPTED_FACE_PCP_BYTES = 8 * 1024 * 1024 + 256 * 1024 + SEALED_BOX_OVERHEAD;

type PoseGuardCamera = Awaited<ReturnType<typeof preparePoseGuardCamera>>;

/** The enclave, proof challenge service, and issuer used for Proof of Presence enrollment. */
export type PresenceIssuer = {
  policy: SelfieEnrollmentPolicy;
  endpoint: string;
  audience: string;
  challenge: WebChallengeService;
};

export type PresenceEnrollmentOutcome = EnrollmentResult["state"] | "pending";

export class PoseGuardRejectedError extends Error {
  constructor(readonly reason: "quality_rejected" | "challenge_rejected" | "poseguard_rejected", message: string) {
    super(message);
  }
}

export type RunPresenceEnrollment = (
  video: HTMLVideoElement,
  signal: AbortSignal,
  update: (state: CaptureState) => void,
) => Promise<PresenceEnrollmentOutcome>;

/** The environment's Proof of Presence issuer, or undefined where none is configured. */
export function presenceIssuer(
  environment: ProtocolEnvironment = currentProtocolEnvironment(),
): PresenceIssuer | undefined {
  const { signupServiceOrigin, webChallengeOrigin, selfieEnrollment: policy } = ENVIRONMENTS[environment];
  if (!policy || !webChallengeOrigin) return undefined;
  // The dev server proxies both paths. The signed audience and challenge issuer stay upstream.
  const local = import.meta.env.DEV ? window.location.origin : undefined;
  return {
    policy,
    endpoint: new URL("/api/v2/identity", local ?? signupServiceOrigin).href,
    audience: signupServiceOrigin,
    challenge: {
      endpoint: new URL(WEB_ENROLLMENT_CHALLENGE_PATH, local ?? webChallengeOrigin).href,
      issuer: webChallengeOrigin,
    },
  };
}

/** A Proof of Presence enrollment, run once per capture attempt. */
export type PresenceEnrollment = RunPresenceEnrollment & {
  /**
   * Whether the issuer may have accepted a capture whose credential is not stored yet. Only this
   * enrollment holds what recovers it, so the wallet must not move to another tab meanwhile.
   */
  hasUnresolvedSubmission(): boolean;
};

/** How long an unattended, unresolved submission keeps other tabs out. */
const UNRESOLVED_HOLD_MS = 10 * 60_000;
/** How often a kept hold checks whether its submission resolved, e.g. a save that outlived the wait. */
const UNRESOLVED_CHECK_MS = 5_000;

/**
 * Runs each attempt of `enroll`, then `finish` after a completed one, under the tab's busy hold,
 * so another tab cannot take the wallet mid-capture, issuance or `finish`. The hold outlives an
 * attempt while a submitted capture is unresolved, for at most UNRESOLVED_HOLD_MS unattended.
 */
export function holdingBusy(
  enroll: PresenceEnrollment,
  holdBusy: () => Promise<() => void>,
  finish: (signal: AbortSignal, update: (state: CaptureState) => void) => Promise<void>,
  /** The wallet session; ending it ends the hold. */
  walletSignal: AbortSignal,
  unresolvedHoldMs = UNRESOLVED_HOLD_MS,
  checkMs = UNRESOLVED_CHECK_MS,
): RunPresenceEnrollment {
  let release: (() => void) | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let check: ReturnType<typeof setInterval> | undefined;
  const settle = () => {
    clearTimeout(expiry);
    clearInterval(check);
  };
  const unhold = () => {
    settle();
    release?.();
    release = undefined;
  };
  onAbort(walletSignal, unhold);
  return async (video, signal, update) => {
    settle();
    release ??= await holdBusy();
    // Read in `finally` if `hasUnresolvedSubmission()` throws in `catch`; the rule misses that path.
    // eslint-disable-next-line no-useless-assignment
    let keep = false;
    try {
      const outcome = await enroll(video, signal, update);
      keep = outcome === "pending";
      if (outcome === "completed") await finish(signal, update);
      return outcome;
    } catch (cause) {
      keep = enroll.hasUnresolvedSubmission();
      throw cause;
    } finally {
      if (keep) {
        expiry = setTimeout(unhold, unresolvedHoldMs);
        check = setInterval(() => {
          if (!enroll.hasUnresolvedSubmission()) unhold();
        }, checkMs);
      } else {
        unhold();
      }
    }
  };
}

/**
 * Enrolls a Proof of Presence credential into `wallet`, whose account must already be registered.
 * The returned run resumes a submitted capture that has no result yet and captures anew once
 * the issuer has failed one. `walletSignal` ends the enrollment with the wallet's session.
 */
export function createPresenceEnrollment(
  wallet: WalletKit,
  issuer: PresenceIssuer,
  walletSignal: AbortSignal,
  prepareCamera = preparePoseGuardCamera,
  indexerSyncDelays = INDEXER_SYNC_DELAYS_MS,
): PresenceEnrollment {
  let submitted: { receipt: EnrollmentReceipt; factor: string; encryptedFacePcp: Uint8Array } | undefined;
  // The issuer's final answer for `submitted`: it issues nothing for a duplicate face.
  let duplicate = false;
  let saved = false;
  let savePromise: Promise<void> | undefined;
  let inFlight = false;

  function discardSubmission() {
    submitted?.encryptedFacePcp.fill(0);
    submitted = undefined;
  }
  onAbort(walletSignal, () => {
    // Wait for the write to settle before clearing the encrypted Face PCP.
    if (savePromise) void savePromise.then(discardSubmission, discardSubmission);
    else discardSubmission();
  });

  const run: RunPresenceEnrollment = async (video, viewSignal, update) => {
    if (inFlight) throw new Error("A PoseGuard attempt is already running.");
    inFlight = true;
    const signal = AbortSignal.any([viewSignal, walletSignal]);
    const signupOptions = { endpoint: issuer.endpoint, audience: issuer.audience, signal };
    try {
      signal.throwIfAborted();
      if (saved || duplicate) {
        // The end screen follows the processing screen, so a run that has nothing left to do still shows it.
        update(checking());
        return duplicate ? "duplicate" : "completed";
      }
      if (savePromise) {
        update(checking());
        return await waitForSave(savePromise, signal);
      }
      if (!submitted) {
        const { capture, encryptedFacePcp, blindingFactor, authorization } = await capturePoseGuard(
          wallet, issuer, video, signal, update, prepareCamera, indexerSyncDelays,
        );
        try {
          signal.throwIfAborted();
          update(checking());
          const receipt = await logPoseGuardStep("signup_submit", () =>
            submitEnrollment(capture, authorization, signupOptions, receipt => {
              // Keep the capture ID even if the server accepted the PUT and the response was lost.
              submitted = { receipt, factor: blindingFactor, encryptedFacePcp };
            }),
          );
          submitted = { receipt, factor: blindingFactor, encryptedFacePcp };
        } catch (error) {
          const status = error instanceof SignupServiceError ? error.status : undefined;
          const rejected = status !== undefined && status >= 400 && status < 500 && status !== 408;
          if (!signal.aborted && (error instanceof TypeError || rejected)) {
            submitted = undefined;
          }
          throw error;
        } finally {
          if (walletSignal.aborted) discardSubmission();
          if (!submitted) encryptedFacePcp.fill(0);
          authorization.proofCbor.fill(0);
        }
      }

      update(checking());
      try {
        signal.throwIfAborted();
        const { receipt, factor, encryptedFacePcp } = submitted;
        const result = await pollEnrollment(receipt, signupOptions);
        if (result.state !== "completed") {
          // A failed capture can be retaken. A duplicate face stays one, so its result is kept.
          duplicate = result.state === "duplicate";
          discardSubmission();
          return result.state;
        }
        const { credential } = result;
        // The write can outlive the wait and owns the credential bytes until it settles.
        savePromise = (async () => {
          try {
            update(checking());
            signal.throwIfAborted();
            await wallet.storeCredential(credential, factor, encryptedFacePcp, 11n);
            saved = true;
            savePromise = undefined;
          } finally {
            if (saved) discardSubmission();
            credential.fill(0);
          }
        })();
        return await waitForSave(savePromise, signal);
      } catch (error) {
        if (error instanceof SignupServiceError && error.code === "polling_timeout") return "pending";
        throw error;
      }
    } finally {
      inFlight = false;
    }
  };

  return Object.assign(run, {
    hasUnresolvedSubmission: () => submitted !== undefined,
  });

  async function waitForSave(operation: Promise<void>, signal: AbortSignal): Promise<"completed" | "pending"> {
    const timeout = AbortSignal.timeout(30_000);
    try {
      await abortable(operation, AbortSignal.any([signal, timeout]));
      return "completed";
    } catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted && error === timeout.reason) return "pending";
      savePromise = undefined;
      throw error;
    }
  }
}

async function capturePoseGuard(
  wallet: WalletKit,
  issuer: PresenceIssuer,
  video: HTMLVideoElement,
  signal: AbortSignal,
  update: (state: CaptureState) => void,
  prepareCamera: typeof preparePoseGuardCamera,
  indexerSyncDelays: readonly number[],
) {
  signal.throwIfAborted();
  update({ ...INITIAL_CAPTURE_STATE, title: "Getting ready", hint: "" });
  const setup = new AbortController();
  const setupSignal = AbortSignal.any([signal, setup.signal]);
  let openedCamera: PoseGuardCamera | undefined;
  let proofCbor: Uint8Array | undefined;
  try {
    const credentialReady = logPoseGuardStep("prepare_credential", () =>
      prepareEnrollmentCredential(wallet, setupSignal, update, indexerSyncDelays),
    );
    const zkpAuthentication = new ZkpAuthentication(issuer.challenge);
    const challengeReady = logPoseGuardStep("ownership_challenge", () =>
      zkpAuthentication.getZkpAuthChallenge(setupSignal),
    );
    const authorizationReady = Promise.all([credentialReady, challengeReady]).then(async ([credential, challenge]) => {
      setupSignal.throwIfAborted();
      assertEnrollmentChallengeLive(challenge);
      const proofSignal = AbortSignal.any([setupSignal, AbortSignal.timeout(OWNERSHIP_PROOF_TIMEOUT_MS)]);
      const proof = await logPoseGuardStep("ownership_proof", () => {
        const operation = wallet.proveCredentialSub(
          challenge.nonce, WEB_ENROLLMENT_CONTEXT, credential.blindingFactor, credential.sub,
        ).then(bytes => {
          if (proofSignal.aborted) {
            bytes.fill(0);
            proofSignal.throwIfAborted();
          }
          proofCbor = bytes;
          return bytes;
        });
        return abortable(operation, proofSignal);
      });
      return { challenge, proofCbor: proof };
    });

    // Opening the camera and detector can overlap proving once the indexer has the wallet's leaf.
    const cameraReady = credentialReady.then(() => {
      setupSignal.throwIfAborted();
      update({ ...INITIAL_CAPTURE_STATE, title: "Getting ready", hint: "" });
      const deadline = AbortSignal.any([setupSignal, AbortSignal.timeout(CAMERA_START_TIMEOUT_MS)]);
      const opening = prepareCamera(video, setupSignal, update).then(camera => {
        if (setupSignal.aborted) {
          camera.close();
          setupSignal.throwIfAborted();
        }
        openedCamera = camera;
        return camera;
      });
      return abortable(opening, deadline);
    });

    // WalletKit serializes RPCs in its worker. Start the TEE's capture window after proving.
    const [{ sub, blindingFactor }, camera, authorization] = await Promise.all([
      credentialReady,
      cameraReady,
      authorizationReady,
    ]);
    camera.signal.throwIfAborted();
    assertEnrollmentChallengeLive(authorization.challenge);
    const { capture, encryptedFacePcp } = await captureAttestedEnrollment(wallet, issuer.policy, sub, camera, signal, update);
    // The caller takes ownership of the proof bytes for submission.
    proofCbor = undefined;
    return { capture, encryptedFacePcp, blindingFactor, authorization };
  } finally {
    setup.abort();
    openedCamera?.close();
    proofCbor?.fill(0);
  }
}

async function captureAttestedEnrollment(
  wallet: WalletKit,
  policy: SelfieEnrollmentPolicy,
  sub: string,
  camera: PoseGuardCamera,
  signal: AbortSignal,
  update: (state: CaptureState) => void,
) {
  const diagnostics = import.meta.env.POSEGUARD_DIAGNOSTICS ? recordCaptureAttempt() : undefined;
  const enrollmentSignal = AbortSignal.any([signal, AbortSignal.timeout(TEE_CAPTURE_TIMEOUT_MS)]);
  let images: PoseGuardImages | undefined;
  let encryptedFacePcp: Uint8Array | undefined;

  try {
    update({ phase: "checking", title: "Getting ready", hint: "", progress: 0, cameraReady: true });
    const requestedAt = performance.now();
    const operation = wallet.enrollSelfieWithPoseGuard(
      JSON.stringify({ endpoint: policy.endpoint, releases: policy.releases }),
      sub,
      async (prompt, callbackSignal) => {
        logPoseGuardEvent("poseguard_prompt", { durationMs: Math.round(performance.now() - requestedAt) });
        const captureSignal = AbortSignal.any([enrollmentSignal, camera.signal, callbackSignal]);
        const captured = await collectPoseGuardImages(prompt, captureSignal, camera.readFrame, update, diagnostics);
        if (captureSignal.aborted) {
          clearImages(captured);
          captureSignal.throwIfAborted();
        }
        images = captured;
        update(checking());
        camera.close();
        return images;
      },
      enrollmentSignal,
    ).then(result => {
      if (result.status === "success") {
        if (enrollmentSignal.aborted) result.enrollment.encryptedCustody.fill(0);
        else encryptedFacePcp = result.enrollment.encryptedCustody;
      }
      return result;
    });
    const result = await abortable(operation, enrollmentSignal);
    enrollmentSignal.throwIfAborted();
    if (result.status !== "success") {
      diagnostics?.rejected(result);
      throw teeRejection(result);
    }
    diagnostics?.accepted();
    if (!images) throw new Error("WalletKit finished before collecting the PoseGuard captures.");
    const capture = EnrollmentCaptureSchema.parse({
      fields: result.enrollment.fields,
      attestation_header: result.enrollment.attestationHeader,
    });
    const identity = validateEnrollmentCapture(capture);
    if (identity.sub !== sub) throw new Error("The selfie enrollment does not match this wallet.");
    if (import.meta.env.DEV) {
      const encoder = new TextEncoder();
      logPoseGuardEvent("poseguard_bundle_validated", {
        fieldCount: capture.fields.length,
        multipartFieldBytes: Object.fromEntries(capture.fields.map(({ name, value }) => [name, encoder.encode(value).byteLength])),
        nitroHeaderBytes: capture.attestation_header.length,
        walletSubjectMatches: true,
      });
    }
    if (!encryptedFacePcp || encryptedFacePcp.byteLength <= SEALED_BOX_OVERHEAD || encryptedFacePcp.byteLength > MAX_ENCRYPTED_FACE_PCP_BYTES) {
      throw new Error("Invalid encrypted Face PCP.");
    }
    return { capture, encryptedFacePcp };
  } catch (error) {
    encryptedFacePcp?.fill(0);
    // Keeps a TEE verdict already recorded; otherwise marks where the attempt ended.
    diagnostics?.failed(error);
    throw error;
  } finally {
    if (images) clearImages(images);
  }
}

async function prepareEnrollmentCredential(
  wallet: WalletKit,
  signal: AbortSignal,
  update: (state: CaptureState) => void,
  syncDelays: readonly number[],
) {
  const started = performance.now();
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await abortable(wallet.prepareCredential(11n), signal);
    } catch (error) {
      const pending = indexerSyncPending(error);
      if (!pending) throw error;
      logPoseGuardEvent("poseguard_indexer_sync", { attempt: attempt + 1, code: pending, elapsedMs: Math.round(performance.now() - started) });
      const delay = syncDelays[attempt];
      if (delay === undefined) throw new WalletOpenError("World ID is syncing. Try again in a moment.", { cause: error });
      if (attempt === 0) update({ ...INITIAL_CAPTURE_STATE, title: "Waiting for your World ID to sync", hint: "" });
      // Jitter keeps clients that registered together from retrying in lockstep.
      await pause(delay * (0.75 + Math.random() * 0.5), signal);
    }
  }
}

/** The indexer code when its tree has not yet caught up with a new account, otherwise undefined. */
function indexerSyncPending(error: unknown): "invalid_leaf_index" | "locked" | undefined {
  const prefix = "network_error at indexer: ";
  if (!(error instanceof Error) || error.name !== "WalletKitError" ||
    !("code" in error) || error.code !== "NetworkError" || !error.message.startsWith(prefix)) return;
  const body = error.message.slice(prefix.length).split(" (NetworkError {", 1)[0];
  if (/"code"\s*:\s*"invalid_leaf_index"/.test(body) && /"message"\s*:\s*"Leaf index out of range\."/.test(body)) return "invalid_leaf_index";
  if (/"code"\s*:\s*"locked"/.test(body) && /"message"\s*:\s*"Insertion is still pending\."/.test(body)) return "locked";
}

function teeRejection(result: SelfieCaptureFailure): PoseGuardRejectedError {
  if (result.reason === "challenge") {
    const step = result.index + 2;
    logPoseGuardEvent("poseguard_rejected", { step, reason: result.challengeReason });
    const reason = result.challengeReason === "quality_rejected" ? "quality_rejected" : "challenge_rejected";
    return new PoseGuardRejectedError(reason, `Capture rejected at step ${step}. Try again.`);
  }
  logPoseGuardEvent("poseguard_rejected", { reason: result.reason });
  if (result.reason === "quality_rejected") {
    return new PoseGuardRejectedError("quality_rejected", "Center frame failed the quality check. Keep your face in view and try again.");
  }
  return new PoseGuardRejectedError("poseguard_rejected", "PoseGuard rejected the captures. Try again.");
}

function clearImages(images: PoseGuardImages) {
  images.centralPng.fill(0);
  for (const image of images.captures) image.fill(0);
}

// Everything after capture shows one message, so the screen doesn't step through internal stages.
function checking(): CaptureState {
  return { phase: "checking", title: "Processing liveness", hint: "This might take a few seconds", progress: 1, cameraReady: false };
}
