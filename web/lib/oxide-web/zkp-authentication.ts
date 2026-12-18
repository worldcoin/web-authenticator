import { keccak256, stringToHex } from "viem";
import { z } from "zod";
import { isCanonicalUuid } from "../../schemas/face-enrollment";
import { fetchUncredentialed } from "../fetch-uncredentialed";
import { InvalidResponseBodyError, readJson } from "../response-body";

// PVS uses FieldElement::from_arbitrary_raw_bytes(b"web|enrollment"): Keccak-256 >> 8.
export const WEB_ENROLLMENT_CONTEXT = `0x${(BigInt(keccak256(stringToHex("web|enrollment"))) >> 8n).toString(16).padStart(64, "0")}`;

export type WebChallengeService = Readonly<{ endpoint: string; issuer: string }>;
export type WebEnrollmentChallenge = Readonly<{ token: string; nonce: string; expiresAt: number }>;

const MAX_CHALLENGE_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = MAX_CHALLENGE_BYTES + 1024; // Allow room for the JSON envelope.
const SIGNATURE_BASE64URL_LENGTH = { ES256: 86, "ML-DSA-65": 4412 };

const envelope = z.object({
  version: z.literal(1),
  challenge_token: z.string().max(MAX_CHALLENGE_BYTES).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
});
const protectedHeader = z.object({
  alg: z.enum(["ES256", "ML-DSA-65"]),
  typ: z.literal("world-id-web-challenge-v1+jwt"),
  kid: z.string().refine(isCanonicalUuid),
});
const payload = z.object({
  iss: z.string(),
  aud: z.literal("web-face-signup-service"),
  challenge_type: z.literal("enrollment"),
  nonce: z.string().regex(/^0x[0-9a-f]{64}$/),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});

/**
 * Modeled after Oxide's `ZkpAuthentication`. The web PVS endpoint returns a
 * signed token with the nonce used by WalletKit for a WIP-103 ownership proof.
 *
 * @see https://github.com/worldcoin/oxide/blob/996154744de0dc685c21968cc3d4d76d0b9afe3f/oxide/src/zkp_authentication/mod.rs#L280
 */
export class ZkpAuthentication {
  constructor(private readonly service: WebChallengeService) {}

  async getZkpAuthChallenge(signal: AbortSignal): Promise<WebEnrollmentChallenge> {
    const timeout = AbortSignal.timeout(10_000);
    const deadline = AbortSignal.any([signal, timeout]);
    deadline.throwIfAborted();

    let response: Response;
    try {
      response = await fetchUncredentialed(this.service.endpoint, { method: "POST" }, deadline);
    } catch (cause) {
      signal.throwIfAborted();
      throw challengeRequestError(timeout, cause);
    }
    if (response.status !== 201) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Could not get an enrollment challenge (HTTP ${response.status}). Try again.`);
    }

    let value: unknown;
    try {
      value = await readJson(response, deadline, MAX_RESPONSE_BYTES);
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof InvalidResponseBodyError) throw invalidChallenge();
      throw challengeRequestError(timeout, cause);
    }
    return parseWebEnrollmentChallenge(value, this.service.issuer);
  }
}

export function assertEnrollmentChallengeLive(challenge: WebEnrollmentChallenge): void {
  if (challenge.expiresAt <= Math.floor(Date.now() / 1000)) {
    throw new Error("Your enrollment challenge expired. Try again to get a fresh challenge.");
  }
}

// The browser reads the nonce. PVS verifies the signature, subject, nonce freshness and replay.
function parseWebEnrollmentChallenge(value: unknown, issuer: string): WebEnrollmentChallenge {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) throw invalidChallenge();
  const token = parsed.data.challenge_token;
  const [header, claims, signature] = token.split(".");
  const parsedHeader = protectedHeader.safeParse(decodePart(header));
  if (!parsedHeader.success || signature.length !== SIGNATURE_BASE64URL_LENGTH[parsedHeader.data.alg]) {
    throw invalidChallenge();
  }
  const result = payload.safeParse(decodePart(claims));
  if (!result.success || result.data.iss !== issuer || result.data.exp <= result.data.iat) throw invalidChallenge();
  const challenge = { token, nonce: result.data.nonce, expiresAt: result.data.exp };
  assertEnrollmentChallengeLive(challenge);
  return challenge;
}

function decodePart(part: string): unknown {
  try {
    const binary = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw invalidChallenge();
  }
}

function invalidChallenge(): Error {
  return new Error("The proof verification service returned an invalid enrollment challenge. Try again.");
}

function challengeRequestError(timeout: AbortSignal, cause: unknown): Error {
  return new Error(timeout.aborted
    ? "Getting an enrollment challenge timed out. Try again."
    : "Could not reach the proof verification service. Check your connection and try again.", { cause });
}
