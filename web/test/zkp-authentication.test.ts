import { expect, spyOn, test } from "bun:test";
import { WEB_ENROLLMENT_CHALLENGE_PATH } from "../../config/environment";
import { WEB_ENROLLMENT_CONTEXT, ZkpAuthentication } from "../lib/oxide-web/zkp-authentication";
import { CHALLENGE_ISSUER, ENROLLMENT_NONCE, enrollmentChallengeResponse, enrollmentChallengeToken } from "./fixtures/enrollment";

const challengeService = { endpoint: CHALLENGE_ISSUER + WEB_ENROLLMENT_CHALLENGE_PATH, issuer: CHALLENGE_ISSUER };
const zkpAuthentication = new ZkpAuthentication(challengeService);

test("requests an enrollment challenge and keeps the original signed token and nonce", async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = enrollmentChallengeToken({ exp });
  const fetched = spyOn(globalThis, "fetch").mockResolvedValue(enrollmentChallengeResponse(token));
  try {
    await expect(zkpAuthentication.getZkpAuthChallenge(new AbortController().signal)).resolves.toEqual({
      token, nonce: ENROLLMENT_NONCE, expiresAt: exp,
    });
    expect(fetched.mock.calls).toEqual([[challengeService.endpoint, expect.objectContaining({
      method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
    })]]);
    expect(WEB_ENROLLMENT_CONTEXT).toBe("0x00bdabf89be5b72b3b5975f8a458411a597ec1bc4ff3762a47dd1782b13ade53");
  } finally {
    fetched.mockRestore();
  }
});

test("rejects invalid PVS envelopes and challenges before using their nonces", async () => {
  const fetched = spyOn(globalThis, "fetch");
  const signal = new AbortController().signal;
  try {
    for (const response of [
      Response.json({ version: 2, challenge_token: enrollmentChallengeToken() }, { status: 201 }),
      Response.json({ version: 1, challenge_token: "x".repeat(8193) }, { status: 201 }),
      enrollmentChallengeResponse("invalid"),
      enrollmentChallengeResponse(enrollmentChallengeToken({ iss: "https://other.test" })),
      enrollmentChallengeResponse(enrollmentChallengeToken({ aud: "other-service" })),
      enrollmentChallengeResponse(enrollmentChallengeToken({ challenge_type: "teedi_migration" })),
      enrollmentChallengeResponse(enrollmentChallengeToken({ nonce: "0x01" })),
      enrollmentChallengeResponse(enrollmentChallengeToken({}, { alg: "none" })),
    ]) {
      fetched.mockResolvedValueOnce(response);
      await expect(zkpAuthentication.getZkpAuthChallenge(signal)).rejects.toThrow("invalid enrollment challenge");
    }
    const exp = Math.floor(Date.now() / 1000) - 1;
    fetched.mockResolvedValueOnce(enrollmentChallengeResponse(enrollmentChallengeToken({ iat: exp - 3600, exp })));
    await expect(zkpAuthentication.getZkpAuthChallenge(signal)).rejects.toThrow("enrollment challenge expired");
    fetched.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(zkpAuthentication.getZkpAuthChallenge(signal)).rejects.toThrow("HTTP 503");
  } finally {
    fetched.mockRestore();
  }
});

test("challenge reads stop when the request deadline expires", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const cancelled = Promise.withResolvers<void>();
  const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream({
    cancel: () => cancelled.resolve(),
  }), { status: 201, headers: { "Content-Type": "application/json" } }));
  try {
    const result = zkpAuthentication.getZkpAuthChallenge(new AbortController().signal);
    await Bun.sleep(0);
    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    await expect(result).rejects.toThrow("enrollment challenge timed out");
    await cancelled.promise;
  } finally {
    timeout.mockRestore();
    fetched.mockRestore();
  }
});
