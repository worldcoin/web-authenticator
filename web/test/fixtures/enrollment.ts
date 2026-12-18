import type { EnrollmentCapture } from "../../schemas/face-enrollment";

export const CAPTURE_ID = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff";
export const CHALLENGE_ISSUER = "https://pvs.test";
export const ENROLLMENT_NONCE = `0x${"00".repeat(31)}01`;

/** Synthetic v2 fields matching the TEE/signup contract; no real biometric or Nitro evidence. */
export function enrollmentCapture(): EnrollmentCapture {
  return {
    fields: Object.entries({
      contract_version: "2",
      sub: "0x1f",
      capture_id: CAPTURE_ID,
      timestamp: "1700000000",
      face_embedding_shares_0: btoa(String.fromCharCode(...new Uint8Array(80).fill(1))),
      face_embedding_shares_1: btoa(String.fromCharCode(...new Uint8Array(96).fill(2))),
      face_embedding_shares_2: btoa(String.fromCharCode(...new Uint8Array(128).fill(3))),
      face_embedding_version: "2.0.0",
      face_embedding_type: "ghostfacenet_flipped_mean",
      face_embedding_inference_backend: "face-engine",
      pcp_version: "1",
      associated_data_hash: `0x${"01".repeat(32)}`,
    }).map(([name, value]) => ({ name, value })),
    attestation_header: btoa("synthetic-document"),
  };
}

export function enrollmentChallengeToken(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  signatureBytes = header.alg === "ML-DSA-65" ? 3309 : 64,
): string {
  const iat = Math.floor(Date.now() / 1000);
  const protectedHeader = Buffer.from(JSON.stringify({
    alg: "ES256", typ: "world-id-web-challenge-v1+jwt", kid: "fc863f88-844d-4e7b-8d06-ecb993b4dfb0",
    ...header,
  })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: CHALLENGE_ISSUER,
    aud: "web-face-signup-service",
    challenge_type: "enrollment",
    nonce: ENROLLMENT_NONCE,
    iat,
    exp: iat + 3600,
    ...claims,
  })).toString("base64url");
  // Browser parsing is tested with a placeholder signature. Only PVS authenticates the token.
  return `${protectedHeader}.${payload}.${Buffer.alloc(signatureBytes).toString("base64url")}`;
}

export function enrollmentChallengeResponse(token = enrollmentChallengeToken()): Response {
  return Response.json({ version: 1, challenge_token: token }, { status: 201 });
}
