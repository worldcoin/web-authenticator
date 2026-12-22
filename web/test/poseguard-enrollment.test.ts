import { expect, spyOn, test } from "bun:test";
import { WEB_ENROLLMENT_CHALLENGE_PATH } from "../../config/environment";
import { collectPoseGuardImages, poseDirection, type PoseFrame } from "../lib/poseguard/capture";
import { createPresenceEnrollment, holdingBusy, type PresenceEnrollmentOutcome, type PresenceIssuer } from "../lib/poseguard/enrollment";
import type { PoseGuardCapture, PoseGuardPrompt } from "../lib/poseguard/types";
import type { WalletKit } from "../lib/walletkit";
import { WEB_ENROLLMENT_CONTEXT } from "../lib/oxide-web/zkp-authentication";
import { CAPTURE_ID, CHALLENGE_ISSUER, ENROLLMENT_NONCE, enrollmentCapture, enrollmentChallengeResponse, enrollmentChallengeToken } from "./fixtures/enrollment";

const prompt: PoseGuardPrompt = {
  targets: [
    { targetPitch: 0, targetYaw: 30 },
    { targetPitch: 17, targetYaw: 0 },
    { targetPitch: 0, targetYaw: -30 },
  ],
  expiresAt: 0,
  captureTimeoutMs: 10_000,
};

function fixtureIssuer(origin: string | URL = "https://signup.test"): PresenceIssuer {
  return {
    policy: { endpoint: "wss://tee.test", releases: [] },
    endpoint: new URL("/api/v2/identity", origin).href,
    audience: "https://signup.test",
    challenge: { endpoint: new URL(WEB_ENROLLMENT_CHALLENGE_PATH, origin).href, issuer: CHALLENGE_ISSUER },
  };
}

function cameraFrames(
  pitch = -17,
  encode: (marker: number, signal: AbortSignal) => Promise<Uint8Array> = async marker => Uint8Array.of(marker),
) {
  // Include an out-of-tolerance frame before the final accepted image at each target.
  const readings = [
    [0, 0, 0], [600, 0, 0], [1200, 0, 0],
    [1300, -30, 0], [1400, 30, 0], [1700, 30, 0],
    [1800, 0, -pitch], [1900, 0, pitch], [2200, 0, pitch],
    [2300, 30, 0], [2400, -30, 0], [2700, -30, 0],
  ];
  const encoded: number[] = [];
  const released: number[] = [];
  let index = 0;
  const readFrame = async (): Promise<PoseFrame> => {
    const candidate = readings[index];
    if (!candidate) throw new Error("PoseGuard requested an unexpected frame.");
    const marker = index++;
    const [timestamp, yaw, pitch] = candidate;
    return {
      timestamp,
      pose: { yaw, pitch, roll: 0, left: 0.2, right: 0.8, top: 0.2, bottom: 0.8 },
      dimensions: { png: [758, 1080] },
      png(signal) { encoded.push(marker); return encode(marker, signal); },
      release() { released.push(marker); },
    };
  };
  return { readFrame, encoded, released };
}

/** PNG encodes that finish when the test says so, and reject when their signal aborts, as the PNG encoder's do. */
function manualEncodes() {
  const started: number[] = [];
  const settlers = new Map<number, { finish: () => Uint8Array; fail: (error: unknown) => void }>();
  const encode = (marker: number, signal: AbortSignal) => new Promise<Uint8Array>((resolve, reject) => {
    started.push(marker);
    settlers.set(marker, {
      finish: () => { const bytes = Uint8Array.of(marker, marker); resolve(bytes); return bytes; },
      fail: reject,
    });
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return {
    encode,
    started,
    finish: (marker: number) => settlers.get(marker)!.finish(),
    fail: (marker: number, error: unknown) => settlers.get(marker)!.fail(error),
  };
}

async function until(condition: () => boolean) {
  while (!condition()) await new Promise(resolve => setTimeout(resolve, 1));
}

const zeroed = (bytes: Uint8Array) => bytes.every(byte => byte === 0);

test.each([
  { issuedPitch: 17, direction: "up", degrees: 90 },
  { issuedPitch: -18, direction: "down", degrees: 270 },
])("captures the accepted frames in order for a $direction prompt", async ({ issuedPitch, direction, degrees }) => {
  const camera = cameraFrames(-issuedPitch);
  const challenge: PoseGuardPrompt = {
    ...prompt,
    targets: [prompt.targets[0], { targetPitch: issuedPitch, targetYaw: 0 }, prompt.targets[2]],
  };
  const directions: string[] = [];
  const confirmations: number[] = [];
  const images = await collectPoseGuardImages(challenge, new AbortController().signal, camera.readFrame, state => {
    if (state.phase === "captured") {
      confirmations.push(state.poseStep!.index);
      expect(camera.encoded).toHaveLength(confirmations.length);
      expect(state.progress).toBe(confirmations.length / 4);
    }
    if (state.phase !== "framing" || state.poseStep?.index !== directions.length + 1) return;
    expect(state.poseStep.total).toBe(4);
    if (state.poseStep.index === 3) {
      expect(state.target).toEqual({ pitch: -issuedPitch, yaw: 0 });
      expect(poseDirection(state.target!)).toEqual({ label: direction, degrees });
    }
    directions.push(state.title);
  });
  expect(directions).toEqual(["Look straight", "Turn left", `Look ${direction}`, "Turn right"]);
  expect([images.centralPng, ...images.captures].map(frame => frame[0])).toEqual([2, 5, 8, 11]);
  expect(camera.encoded).toEqual([2, 5, 8, 11]);
  expect(confirmations).toEqual([1, 2, 3, 4]);
  expect(camera.released).toHaveLength(12);
});

test("shows each next target while earlier PNGs encode, and returns the PNGs in step order", async () => {
  const encodes = manualEncodes();
  const camera = cameraFrames(-17, encodes.encode);
  const shown: { step: number; encoding: number }[] = [];
  const capture = collectPoseGuardImages(prompt, new AbortController().signal, camera.readFrame, state => {
    const step = state.poseStep?.index;
    if (state.phase === "framing" && step && step !== shown.at(-1)?.step) shown.push({ step, encoding: encodes.started.length });
  });
  await until(() => encodes.started.length === 4);
  expect(shown).toEqual([{ step: 1, encoding: 0 }, { step: 2, encoding: 1 }, { step: 3, encoding: 2 }, { step: 4, encoding: 3 }]);
  for (const marker of [11, 5, 8, 2]) encodes.finish(marker);
  const images = await capture;
  expect([images.centralPng, ...images.captures].map(frame => frame[0])).toEqual([2, 5, 8, 11]);
});

test.each([
  { label: "during the capture", failed: 5, finished: [2] },
  { label: "after the last step", failed: 11, finished: [2, 5, 8] },
])("fails with the error of an encode that fails $label, and zeroes the PNGs already encoded", async ({ failed, finished }) => {
  const encodes = manualEncodes();
  const camera = cameraFrames(-17, encodes.encode);
  const failure = new Error("Could not capture a PNG frame.");
  const capture = collectPoseGuardImages(prompt, new AbortController().signal, camera.readFrame, () => {});
  await until(() => encodes.started.includes(failed));
  const kept = finished.map(marker => encodes.finish(marker));
  encodes.fail(failed, failure);
  await expect(capture).rejects.toBe(failure);
  expect(kept.every(zeroed)).toBe(true);
  // No step after the failed encode takes a frame.
  expect(camera.encoded).toEqual([2, 5, 8, 11].filter(marker => marker <= failed));
});

test("zeroes the PNG when the capture observer throws", async () => {
  const encodes = manualEncodes();
  const camera = cameraFrames(-17, encodes.encode);
  const failure = new Error("Diagnostics failed");
  const capture = collectPoseGuardImages(prompt, new AbortController().signal, camera.readFrame, () => {}, {
    started() {},
    gated() {},
    captured() { throw failure; },
  });
  await until(() => encodes.started.includes(2));
  const central = encodes.finish(2);
  await expect(capture).rejects.toBe(failure);
  expect(zeroed(central)).toBe(true);
});

test("zeroes the encoded PNGs when the capture is aborted while an encode is pending", async () => {
  const encodes = manualEncodes();
  const camera = cameraFrames(-17, encodes.encode);
  const controller = new AbortController();
  const reason = new Error("Enrollment cancelled");
  const capture = collectPoseGuardImages(prompt, controller.signal, camera.readFrame, () => {});
  await until(() => encodes.started.length === 2);
  const central = encodes.finish(2);
  controller.abort(reason);
  await expect(capture).rejects.toBe(reason);
  expect(zeroed(central)).toBe(true);
});

test.each([
  { pose: { pitch: 19 }, encoded: [2, 5, 8, 11] },
  { pose: { pitch: -5 }, encoded: [2, 5, 8, 11] },
  { pose: { yaw: 17 }, encoded: [2, 5, 8, 11] },
  { pose: { roll: -44 }, encoded: [2, 5, 8, 11] },
  { pose: { pitch: 20 }, encoded: [] },
  { pose: { pitch: -6 }, encoded: [] },
  { pose: { yaw: -18 }, encoded: [] },
  { pose: { roll: 45 }, encoded: [] },
])("uses the TEE's exclusive central limits for $pose", async ({ pose, encoded }) => {
  const camera = cameraFrames();
  const capture = collectPoseGuardImages(prompt, new AbortController().signal, async () => {
    const frame = await camera.readFrame();
    const central = frame.pose?.yaw === 0 && frame.pose.pitch === 0;
    return central && frame.pose ? { ...frame, pose: { ...frame.pose, ...pose } } : frame;
  }, () => {});
  if (encoded.length === 4) await capture;
  else await expect(capture).rejects.toThrow("PoseGuard requested an unexpected frame.");
  expect(camera.encoded).toEqual([...encoded]);
});

test.each([
  { yaw: 20, pitch: 30, roll: 10, encoded: [2, 5, 8, 11] },
  { yaw: 70, pitch: -30, roll: -10, encoded: [2, 5, 8, 11] },
  { yaw: 19, pitch: 0, roll: 0, encoded: [2] },
  { yaw: 71, pitch: 0, roll: 0, encoded: [2] },
  { yaw: 30, pitch: 31, roll: 0, encoded: [2] },
  { yaw: 30, pitch: 0, roll: -11, encoded: [2] },
])("checks both turns at yaw $yaw, pitch $pitch and roll $roll", async ({ yaw, pitch, roll, encoded }) => {
  const camera = cameraFrames();
  const capture = collectPoseGuardImages(prompt, new AbortController().signal, async () => {
    const frame = await camera.readFrame();
    if (!frame.pose?.yaw) return frame;
    return { ...frame, pose: { ...frame.pose, yaw: Math.sign(frame.pose.yaw) * yaw, pitch, roll } };
  }, () => {});
  if (encoded.length === 4) await capture;
  else await expect(capture).rejects.toThrow("PoseGuard requested an unexpected frame.");
  expect(camera.encoded).toEqual([...encoded]);
});

test.each([
  { yaw: 10, encoded: [2, 5, 8, 11] },
  { yaw: -10, encoded: [2, 5, 8, 11] },
  { yaw: 11, encoded: [2, 5] },
])("checks the yaw of a look up against the TEE's tolerance at $yaw°", async ({ yaw, encoded }) => {
  const camera = cameraFrames();
  const capture = collectPoseGuardImages(prompt, new AbortController().signal, async () => {
    const frame = await camera.readFrame();
    return frame.pose && frame.pose.pitch !== 0 ? { ...frame, pose: { ...frame.pose, yaw } } : frame;
  }, () => {});
  if (encoded.length === 4) await capture;
  else await expect(capture).rejects.toThrow("PoseGuard requested an unexpected frame.");
  expect(camera.encoded).toEqual([...encoded]);
});

test.each([
  { label: "two targets", targets: prompt.targets.slice(0, 2) },
  { label: "a yaw beyond 35°", targets: [{ targetPitch: 0, targetYaw: 36 }, ...prompt.targets.slice(1)] },
  { label: "a pitch beyond 20°", targets: [{ targetPitch: -21, targetYaw: 0 }, ...prompt.targets.slice(1)] },
  { label: "a centred target", targets: [{ targetPitch: 0, targetYaw: 0 }, ...prompt.targets.slice(1)] },
  { label: "a non-finite angle", targets: [{ targetPitch: Number.NaN, targetYaw: 30 }, ...prompt.targets.slice(1)] },
  { label: "no capture time", targets: prompt.targets, captureTimeoutMs: 0 },
])("rejects a prompt with $label before reading the camera", async ({ targets, captureTimeoutMs = prompt.captureTimeoutMs }) => {
  let reads = 0;
  // Deliberately outside the WalletKit prompt type: this is what the runtime check guards against.
  const invalid = { ...prompt, targets, captureTimeoutMs } as unknown as PoseGuardPrompt;
  await expect(collectPoseGuardImages(invalid, new AbortController().signal, async () => {
    reads++;
    throw new Error("The camera must not be read.");
  }, () => {})).rejects.toThrow("WalletKit supplied an invalid PoseGuard prompt.");
  expect(reads).toBe(0);
});

test.each([
  { label: "center face is too small in the crop", timestamp: 1200, relativeWidth: 0.5, png: [758, 1080], step: 1, encoded: [] },
  { label: "target face is below the pixel floor", timestamp: 1700, relativeWidth: 0.6, png: [180, 255], step: 2, encoded: [2] },
] as const)("asks the user to move closer when the $label", async ({ timestamp, relativeWidth, png, step, encoded }) => {
  const camera = cameraFrames();
  const controller = new AbortController();
  const stop = new Error("Received distance guidance");
  await expect(collectPoseGuardImages(prompt, controller.signal, async () => {
    const frame = await camera.readFrame();
    if (frame.timestamp !== timestamp || !frame.pose) return frame;
    const left = (1 - relativeWidth) / 2;
    return { ...frame, pose: { ...frame.pose, left, right: 1 - left }, dimensions: { png } };
  }, state => {
    if (state.title !== "Move closer") return;
    expect(state.phase).toBe("framing");
    expect(state.poseStep?.index).toBe(step);
    expect(state.progress).toBe((step - 1) / 4);
    controller.abort(stop);
  })).rejects.toBe(stop);
  expect(camera.encoded).toEqual([...encoded]);
});

test("submits the attested capture once, resumes from the matching receipt and stores the credential", async () => {
  const capture = enrollmentCapture();
  const camera = cameraFrames();
  const request = new AbortController();
  const bundle = {
    fields: capture.fields.map(field => ({ ...field })),
    attestationHeader: capture.attestation_header,
    encryptedCustody: Uint8Array.of(10, 11),
  };
  let puts = 0;
  let polls = 0;
  let sdkCalls = 0;
  let challenges = 0;
  const token = enrollmentChallengeToken({}, { alg: "ML-DSA-65" });
  const proof = Uint8Array.of(0xa1, 0x01, 0x80);
  let stored = 0;
  let closes = 0;
  let closesAtSubmit: number | undefined;
  const submitted: { header: string | null; body?: FormData } = { header: null };
  const polledSubjects: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(incoming) {
      const url = new URL(incoming.url);
      if (url.pathname === WEB_ENROLLMENT_CHALLENGE_PATH) {
        challenges++;
        expect(incoming.method).toBe("POST");
        return enrollmentChallengeResponse(token);
      }
      if (url.pathname !== "/api/v2/identity") return new Response(null, { status: 404 });
      if (incoming.method === "PUT") {
        puts++;
        closesAtSubmit ??= closes;
        submitted.header = incoming.headers.get("X-Nitro-Attestation");
        submitted.body = await incoming.formData();
        return Response.json({}, { status: 503 });
      }
      polls++;
      polledSubjects.push(url.searchParams.get("sub"));
      if (polls === 1) return Response.json({}, { status: 503 });
      return Response.json({
        status: "VERIFIED",
        enrollment_status: { capture_id: CAPTURE_ID, status: "ENROLLMENT_UNIQUE_SUCCESSFUL", credential: "AQI=" },
      });
    },
  });
  try {
    const wallet = {
      async prepareCredential(schema: bigint) {
        expect(schema).toBe(11n);
        return { sub: "0x1f", blindingFactor: "0x2f" };
      },
      async proveCredentialSub(...args: string[]) {
        expect(args).toEqual([ENROLLMENT_NONCE, WEB_ENROLLMENT_CONTEXT, "0x2f", "0x1f"]);
        return proof;
      },
      async storeCredential(bytes: Uint8Array, factor: string, _now: unknown, schema: bigint) {
        expect([...bytes]).toEqual([1, 2]);
        expect(factor).toBe("0x2f");
        expect(schema).toBe(11n);
        stored++;
      },
      async enrollSelfieWithPoseGuard(_config: string, sub: string, key: Uint8Array, capture: PoseGuardCapture, signal: AbortSignal) {
        sdkCalls++;
        expect(sub).toBe("0x1f");
        expect(key.byteLength).toBe(32);
        const captured = await capture(prompt, signal);
        expect([captured.centralPng, ...captured.captures].map(frame => frame[0])).toEqual([2, 5, 8, 11]);
        return { status: "success", enrollment: bundle } as const;
      },
    };
    const run = createPresenceEnrollment(wallet as unknown as WalletKit, fixtureIssuer(server.url),
      request.signal, async (_video, signal) => ({ signal, close() { closes++; }, readFrame: camera.readFrame }));
    const video = {} as HTMLVideoElement;
    const signal = new AbortController().signal;
    await expect(run(video, signal, () => {})).rejects.toThrow("HTTP 503");
    expect(run.hasUnresolvedSubmission()).toBe(true);
    await expect(run(video, signal, () => {})).rejects.toThrow("HTTP 503");
    const checkingTitles = new Set<string>();
    await expect(run(video, signal, state => { if (state.phase === "checking") checkingTitles.add(state.title); })).resolves.toBe("completed");
    // The resumed run polls and saves; neither step is named on screen.
    expect([...checkingTitles]).toEqual(["Processing liveness"]);
    expect({ puts, polls, sdkCalls, challenges }).toEqual({ puts: 1, polls: 2, sdkCalls: 1, challenges: 1 });
    expect(stored).toBe(1);
    // A run after the save still reports processing, which the end screen replaces.
    const afterSave: string[] = [];
    await expect(run(video, signal, state => afterSave.push(state.phase))).resolves.toBe("completed");
    expect(afterSave).toEqual(["checking"]);
    expect(puts).toBe(1);
    expect(polls).toBe(2);
    expect(stored).toBe(1);
    expect(polledSubjects).toEqual(["0x1f", "0x1f"]);
    // The preview is off before anything is submitted: users never watch themselves while it processes.
    expect(closesAtSubmit).toBeGreaterThan(0);
    expect(submitted.header).toBe(capture.attestation_header);
    for (const { name, value } of capture.fields) expect(submitted.body?.get(name)).toBe(value);
    expect(submitted.body?.get("world_id_challenge_token")).toBe(token);
    const file = submitted.body?.get("world_id_ownership_proof") as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(Uint8Array.of(0xa1, 0x01, 0x80));
    expect(proof).toEqual(new Uint8Array(3));
    expect(bundle.encryptedCustody).toEqual(new Uint8Array(2));
  } finally {
    await server.stop(true);
  }
});

test.each([
  { status: "ENROLLMENT_FAILED", first: "failed", second: "completed", captures: 2, stored: 1 },
  { status: "ENROLLMENT_NOT_UNIQUE", first: "duplicate", second: "duplicate", captures: 1, stored: 0 },
] as const)("a $first enrollment run again ends $second after $captures capture(s)", async ({ status, first, second, captures, stored: expectedStored }) => {
  const capture = enrollmentCapture();
  let puts = 0;
  let sdkCalls = 0;
  let stored = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(incoming) {
      if (new URL(incoming.url).pathname === WEB_ENROLLMENT_CHALLENGE_PATH) return enrollmentChallengeResponse();
      if (incoming.method === "PUT") {
        puts++;
        return Response.json({}, { status: 202 });
      }
      return Response.json(puts === 1
        ? { status: "NEW", enrollment_status: { capture_id: CAPTURE_ID, status } }
        : { status: "VERIFIED", enrollment_status: { capture_id: CAPTURE_ID, status: "ENROLLMENT_UNIQUE_SUCCESSFUL", credential: "AQI=" } });
    },
  });
  try {
    const wallet = {
      async prepareCredential() { return { sub: "0x1f", blindingFactor: "0x2f" }; },
      async proveCredentialSub() { return Uint8Array.of(0xa0); },
      async storeCredential() { stored++; },
      async enrollSelfieWithPoseGuard(_config: string, _sub: string, _key: Uint8Array, collect: PoseGuardCapture, signal: AbortSignal) {
        sdkCalls++;
        await collect(prompt, signal);
        return { status: "success", enrollment: {
          fields: capture.fields.map(field => ({ ...field })),
          attestationHeader: capture.attestation_header,
          encryptedCustody: Uint8Array.of(10, 11),
        } } as const;
      },
    };
    const signal = new AbortController().signal;
    const run = createPresenceEnrollment(wallet as unknown as WalletKit, fixtureIssuer(server.url),
      signal, async (_video, signal) => ({ signal, close() {}, readFrame: cameraFrames().readFrame }));
    const attempt = () => run({} as HTMLVideoElement, signal, () => {});

    await expect(attempt()).resolves.toBe(first);
    expect(stored).toBe(0);
    // The issuer answered either way: nothing is left for this tab to recover.
    expect(run.hasUnresolvedSubmission()).toBe(false);
    await expect(attempt()).resolves.toBe(second);
    expect({ puts, sdkCalls, stored }).toEqual({ puts: captures, sdkCalls: captures, stored: expectedStored });
  } finally {
    await server.stop(true);
  }
});

test.each(["succeeds", "fails"] as const)("resumes a credential save that %s after its wait times out", async outcome => {
  const camera = cameraFrames();
  const capture = enrollmentCapture();
  const write = Promise.withResolvers<void>();
  const deadline = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  let writes = 0;
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
    ms === 30_000 && writes > 0 && !deadline.signal.aborted ? deadline.signal : originalTimeout(ms),
  );
  let puts = 0;
  let polls = 0;
  let credentialBytes: Uint8Array | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(incoming) {
      if (new URL(incoming.url).pathname === WEB_ENROLLMENT_CHALLENGE_PATH) return enrollmentChallengeResponse();
      if (incoming.method === "PUT") {
        puts++;
        return Response.json({}, { status: 202 });
      }
      polls++;
      return Response.json({
        status: "VERIFIED",
        enrollment_status: { capture_id: CAPTURE_ID, status: "ENROLLMENT_UNIQUE_SUCCESSFUL", credential: "AQI=" },
      });
    },
  });
  try {
    const wallet = {
      async prepareCredential() { return { sub: "0x1f", blindingFactor: "0x2f" }; },
      async proveCredentialSub() { return Uint8Array.of(0xa0); },
      async enrollSelfieWithPoseGuard(_config: string, _sub: string, _key: Uint8Array, capturePose: PoseGuardCapture, signal: AbortSignal) {
        await capturePose(prompt, signal);
        return {
          status: "success",
          enrollment: { fields: capture.fields, attestationHeader: capture.attestation_header, encryptedCustody: Uint8Array.of(1) },
        } as const;
      },
      async storeCredential(bytes: Uint8Array) {
        writes++;
        credentialBytes = bytes;
        queueMicrotask(() => deadline.abort(new DOMException("Save wait timed out", "TimeoutError")));
        await write.promise;
      },
    };
    const signal = new AbortController().signal;
    const run = createPresenceEnrollment(wallet as unknown as WalletKit, fixtureIssuer(server.url),
      signal, async (_video, signal) => ({ signal, close() {}, readFrame: camera.readFrame }));
    const attempt = () => run({} as HTMLVideoElement, signal, () => {});

    await expect(attempt()).resolves.toBe("pending");
    expect(credentialBytes).toEqual(Uint8Array.of(1, 2));

    if (outcome === "succeeds") {
      const retry = attempt();
      write.resolve();
      await expect(retry).resolves.toBe("completed");
      await expect(attempt()).resolves.toBe("completed");
    } else {
      const error = new Error("The wallet rejected the save");
      write.reject(error);
      await Bun.sleep(0);
      await expect(attempt()).rejects.toBe(error);
    }
    expect({ puts, polls, writes }).toEqual({ puts: 1, polls: 1, writes: 1 });
    expect(credentialBytes).toEqual(new Uint8Array(2));
  } finally {
    timeout.mockRestore();
    write.resolve();
    await server.stop(true);
  }
});

test.each([
  { name: "a tree that never includes the leaf", code: "invalid_leaf_index", message: "Leaf index out of range.", syncsOn: 0, attempts: 3, rejection: "World ID is syncing.", waits: true },
  { name: "an insertion that stays pending", code: "locked", message: "Insertion is still pending.", syncsOn: 0, attempts: 3, rejection: "World ID is syncing.", waits: true },
  { name: "a non-sync indexer error", code: "invalid_leaf_index", message: "Leaf index cannot be 0.", syncsOn: 0, attempts: 1, rejection: "Leaf index cannot be 0.", waits: false },
  { name: "a tree that catches up on the third attempt", code: "invalid_leaf_index", message: "Leaf index out of range.", syncsOn: 3, attempts: 3, rejection: "Camera must wait for enrollment preparation.", waits: true },
])("bounds enrollment preparation retries for $name", async ({ code, message, syncsOn, attempts, rejection, waits }) => {
  const body = JSON.stringify({ code, message });
  const error = Object.assign(new Error(`network_error at indexer: ${body} (NetworkError { status: Some(400) })`), {
    name: "WalletKitError", code: "NetworkError",
  });
  let preparations = 0;
  const wallet = {
    async prepareCredential() {
      if (++preparations === syncsOn) return { sub: "0x1", blindingFactor: "0x2" };
      throw error;
    },
    async proveCredentialSub() { return Uint8Array.of(0xa0); },
  };
  const signal = new AbortController().signal;
  const updates: string[] = [];
  const run = createPresenceEnrollment(wallet as unknown as WalletKit, fixtureIssuer(),
    signal, async () => { throw new Error("Camera must wait for enrollment preparation."); }, [0, 0]);
  const fetched = spyOn(globalThis, "fetch").mockResolvedValue(enrollmentChallengeResponse());
  try {
    await expect(run({} as HTMLVideoElement, signal, state => updates.push(state.title))).rejects.toThrow(rejection);
    expect(preparations).toBe(attempts);
    expect(updates.includes("Waiting for your World ID to sync")).toBe(waits);
    expect(fetched).toHaveBeenCalledTimes(1);
  } finally {
    fetched.mockRestore();
  }
});

test.each(["challenge first", "subject first"] as const)("gates proof and camera setup with %s", async first => {
  const subject = Promise.withResolvers<{ sub: string; blindingFactor: string }>();
  const challenge = Promise.withResolvers<Response>();
  const proof = Promise.withResolvers<Uint8Array>();
  const cameraReady = Promise.withResolvers<void>();
  const openingCamera = Promise.withResolvers<void>();
  const proving = Promise.withResolvers<void>();
  const steps: string[] = [];
  const stop = new Error("TEE start observed");
  const wallet = {
    async prepareCredential() { steps.push("subject"); return subject.promise; },
    async proveCredentialSub(...args: string[]) {
      expect(args).toEqual([ENROLLMENT_NONCE, WEB_ENROLLMENT_CONTEXT, "0x22", "0x11"]);
      steps.push("prove");
      proving.resolve();
      return proof.promise;
    },
    async enrollSelfieWithPoseGuard() { steps.push("TEE"); throw stop; },
  } as unknown as WalletKit;
  const signal = new AbortController().signal;
  const issuer = fixtureIssuer();
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async url => {
    expect(String(url)).toBe(issuer.challenge.endpoint);
    steps.push("challenge");
    return challenge.promise;
  }) as typeof fetch);
  const run = createPresenceEnrollment(wallet, issuer, signal, async (_video, signal) => {
    steps.push("camera");
    openingCamera.resolve();
    await cameraReady.promise;
    return { signal, close() { steps.push("closed"); }, readFrame: cameraFrames().readFrame };
  });
  try {
    const stopped = run({} as HTMLVideoElement, signal, () => {}).catch(error => error);
    expect(steps).toEqual(["subject", "challenge"]);
    if (first === "challenge first") {
      challenge.resolve(enrollmentChallengeResponse());
      await Bun.sleep(0);
      expect(steps).toEqual(["subject", "challenge"]);
    }
    subject.resolve({ sub: "0x11", blindingFactor: "0x22" });
    await openingCamera.promise;
    if (first === "subject first") {
      expect(steps).not.toContain("prove");
      challenge.resolve(enrollmentChallengeResponse());
    }
    await proving.promise;
    const bytes = Uint8Array.of(9, 8);
    if (first === "challenge first") proof.resolve(bytes);
    else cameraReady.resolve();
    await Bun.sleep(0);
    expect(steps).not.toContain("TEE");
    cameraReady.resolve();
    proof.resolve(bytes);
    expect(await stopped).toBe(stop);
    expect(steps.slice(-2)).toEqual(["TEE", "closed"]);
    expect(bytes).toEqual(new Uint8Array(2));
    expect(run.hasUnresolvedSubmission()).toBe(false);
  } finally {
    fetched.mockRestore();
  }
});

test.each(["proof fails", "capture cancelled"] as const)("closes the camera and prevents submission when %s", async failure => {
  const opened = Promise.withResolvers<AbortSignal>();
  const proof = Promise.withResolvers<Uint8Array>();
  const proving = Promise.withResolvers<void>();
  const stop = new Error("Setup stopped");
  let teeCalls = 0;
  const wallet = {
    async prepareCredential() { return { sub: "0x11", blindingFactor: "0x22" }; },
    async proveCredentialSub() { proving.resolve(); return proof.promise; },
    async enrollSelfieWithPoseGuard() { teeCalls++; },
  } as unknown as WalletKit;
  const view = new AbortController();
  const fetched = spyOn(globalThis, "fetch").mockResolvedValue(enrollmentChallengeResponse());
  const run = createPresenceEnrollment(wallet, fixtureIssuer(), new AbortController().signal, async (_video, signal) => {
    opened.resolve(signal);
    return { signal, close() {}, readFrame: cameraFrames().readFrame };
  });
  try {
    const attempt = run({} as HTMLVideoElement, view.signal, () => {}).catch(error => error);
    const cameraSignal = await opened.promise;
    await proving.promise;
    if (failure === "proof fails") proof.reject(stop);
    else view.abort(stop);
    expect(await attempt).toBe(stop);
    const bytes = Uint8Array.of(9, 8);
    if (failure === "capture cancelled") {
      proof.resolve(bytes);
      await Bun.sleep(0);
      expect(bytes).toEqual(new Uint8Array(2));
    }
    expect(cameraSignal.aborted).toBe(true);
    expect(teeCalls).toBe(0);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(run.hasUnresolvedSubmission()).toBe(false);
  } finally {
    fetched.mockRestore();
  }
});

test.each([
  { result: { status: "failed", reason: "quality_rejected" }, message: "Center frame failed the quality check.", reason: "quality_rejected" },
  { result: { status: "failed", reason: "challenge", index: 0, challengeReason: "quality_rejected" }, message: "Capture rejected at step 2.", reason: "quality_rejected" },
  { result: { status: "failed", reason: "challenge", index: 1, challengeReason: "quality_rejected" }, message: "Capture rejected at step 3.", reason: "quality_rejected" },
  { result: { status: "failed", reason: "challenge", index: 0, challengeReason: "pose_mismatch" }, message: "Capture rejected at step 2.", reason: "challenge_rejected" },
  { result: { status: "failed", reason: "extraction_failed" }, message: "PoseGuard rejected the captures.", reason: "poseguard_rejected" },
] as const)("reports $message before authorizing submission", async ({ result, message, reason }) => {
  const camera = cameraFrames();
  const signal = new AbortController().signal;
  const wallet = {
    async prepareCredential() { return { sub: "0x1f", blindingFactor: "0x2f" }; },
    async proveCredentialSub() { return Uint8Array.of(0xa0); },
    async enrollSelfieWithPoseGuard(_config: string, _sub: string, _key: Uint8Array, capture: PoseGuardCapture, signal: AbortSignal) {
      await capture(prompt, signal);
      return result;
    },
  };
  const run = createPresenceEnrollment(wallet as unknown as WalletKit, fixtureIssuer(),
    signal, async (_video, signal) => ({ signal, close() {}, readFrame: camera.readFrame }));
  const fetched = spyOn(globalThis, "fetch").mockResolvedValue(enrollmentChallengeResponse());
  try {
    const attempt = run({} as HTMLVideoElement, signal, () => {});
    await expect(attempt).rejects.toThrow(message);
    await expect(attempt).rejects.toMatchObject({ reason });
    expect(fetched).toHaveBeenCalledTimes(1);
  } finally {
    fetched.mockRestore();
  }
});

test("the busy hold outlives a pending attempt, ends after its cap, and ends with the wallet session", async () => {
  const holds = { taken: 0, released: 0 };
  const holdBusy = async () => { holds.taken++; return () => { holds.released++; }; };
  const outcomes: PresenceEnrollmentOutcome[] = ["pending", "pending", "pending"];
  const enroll = Object.assign(async () => outcomes.shift()!, { hasUnresolvedSubmission: () => true });
  const video = {} as HTMLVideoElement;
  const signal = new AbortController().signal;

  const capped = holdingBusy(enroll, holdBusy, async () => {}, new AbortController().signal, 10);
  expect(await capped(video, signal, () => {})).toBe("pending");
  expect(holds).toEqual({ taken: 1, released: 0 });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(holds).toEqual({ taken: 1, released: 1 });

  const session = new AbortController();
  const ended = holdingBusy(enroll, holdBusy, async () => {}, session.signal, 60_000);
  expect(await ended(video, signal, () => {})).toBe("pending");
  session.abort();
  expect(holds).toEqual({ taken: 2, released: 2 });

  // A save that outlived the wait finishes later: the hold ends once nothing is unresolved.
  let unresolved = true;
  const settling = holdingBusy(Object.assign(async () => "pending" as const, { hasUnresolvedSubmission: () => unresolved }),
    holdBusy, async () => {}, new AbortController().signal, 60_000, 5);
  expect(await settling(video, signal, () => {})).toBe("pending");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(holds).toEqual({ taken: 3, released: 2 });
  unresolved = false;
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(holds).toEqual({ taken: 3, released: 3 });
});
