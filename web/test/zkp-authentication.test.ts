import { expect, spyOn, test } from "bun:test";
import { WEB_ENROLLMENT_CHALLENGE_PATH } from "../../config/environment";
import { WEB_ENROLLMENT_CONTEXT, ZkpAuthentication } from "../lib/oxide-web/zkp-authentication";
import { CHALLENGE_ISSUER, ENROLLMENT_NONCE, enrollmentChallengeResponse, enrollmentChallengeToken } from "./fixtures/enrollment";

const challengeService = { endpoint: CHALLENGE_ISSUER + WEB_ENROLLMENT_CHALLENGE_PATH, issuer: CHALLENGE_ISSUER };
const zkpAuthentication = new ZkpAuthentication(challengeService);

test.each(["ES256", "ML-DSA-65"])("keeps the original %s enrollment challenge token and nonce", async alg => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = enrollmentChallengeToken({ exp }, { alg });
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

test.each([
  { description: "an ES256 header with an ML-DSA-65-sized signature", token: enrollmentChallengeToken({}, { alg: "ES256" }, 3309) },
  { description: "an ML-DSA-65 header with an ES256-sized signature", token: enrollmentChallengeToken({}, { alg: "ML-DSA-65" }, 64) },
  { description: "a truncated ML-DSA-65 signature", token: enrollmentChallengeToken({}, { alg: "ML-DSA-65" }).slice(0, -1) },
  { description: "a non-base64url signature", token: enrollmentChallengeToken({}, { alg: "ML-DSA-65" }).slice(0, -1) + "+" },
])("rejects $description", async ({ token }) => {
  const fetched = spyOn(globalThis, "fetch").mockResolvedValue(enrollmentChallengeResponse(token));
  try {
    await expect(zkpAuthentication.getZkpAuthChallenge(new AbortController().signal)).rejects.toThrow("invalid enrollment challenge");
  } finally {
    fetched.mockRestore();
  }
});

test("accepts an 8192-character token and rejects an 8193-character token", async () => {
  const alg = "ML-DSA-65";
  const token = enrollmentChallengeToken({ padding: "x".repeat(2519) }, { alg });
  const oversized = enrollmentChallengeToken({ padding: "x".repeat(2520) }, { alg });
  expect(token).toHaveLength(8192);
  expect(oversized).toHaveLength(8193);

  const fetched = spyOn(globalThis, "fetch");
  const signal = new AbortController().signal;
  try {
    fetched.mockResolvedValueOnce(enrollmentChallengeResponse(token));
    await expect(zkpAuthentication.getZkpAuthChallenge(signal)).resolves.toMatchObject({ token });
    fetched.mockResolvedValueOnce(enrollmentChallengeResponse(oversized));
    await expect(zkpAuthentication.getZkpAuthChallenge(signal)).rejects.toThrow("invalid enrollment challenge");
  } finally {
    fetched.mockRestore();
  }
});

test("rejects a response over 9 KiB even when its challenge token fits", async () => {
  const token = enrollmentChallengeToken({}, { alg: "ML-DSA-65" });
  const json = await enrollmentChallengeResponse(token).text();
  const response = (bytes: number) => new Response(json.padEnd(bytes), {
    status: 201, headers: { "Content-Type": "application/json" },
  });

  const fetched = spyOn(globalThis, "fetch");
  const signal = new AbortController().signal;
  try {
    fetched.mockResolvedValueOnce(response(9 * 1024));
    await expect(zkpAuthentication.getZkpAuthChallenge(signal)).resolves.toMatchObject({ token });
    fetched.mockResolvedValueOnce(response(9 * 1024 + 1));
    await expect(zkpAuthentication.getZkpAuthChallenge(signal)).rejects.toThrow("invalid enrollment challenge");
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
