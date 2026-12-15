import { afterEach, expect, spyOn, test } from "bun:test";
import { keccak256, stringToHex } from "viem";
import { ENVIRONMENTS, WORLD_CHAIN_RPC_URL } from "../../config/environment";
import { signedRequest, signedDeepFaceRequest, encryptedRequest, rpRegistryReply } from "../../tests/integration/fixtures/request";
import { routeRequest } from "../lib/request-router";
import { publicRequestUnsupportedReason } from "../lib/idkit-request";
import { parseConnector, returnUrl } from "../lib/connector";
import { parsePayload, validateSignature } from "../lib/proof-request";
import { proveAndDeliver } from "../lib/prove";
import type { WalletKit } from "../lib/walletkit";
import { proofResponse } from "./fixtures/proof-response";

let restore: (() => void) | undefined;
afterEach(() => { restore?.(); });
const signal = () => new AbortController().signal;
async function loadIDKit(href: string) {
  const request = await routeRequest(href, signal(), () => {});
  if (request?.type !== "wld") throw new Error("Expected an IDKit request");
  return request;
}

const proofContextBase = "https://staging-developer.worldcoin.org/api/v4/proof-context/";

async function fixture({ returnToUrl, envelope, proofContext }: {
  returnToUrl?: string;
  envelope?: object;
  proofContext?: (init: RequestInit) => Response | Promise<Response>;
} = {}) {
  const { payload, registry } = await signedRequest();
  if (returnToUrl !== undefined) payload.return_to_url = returnToUrl;
  const encrypted = await encryptedRequest(envelope ?? payload);
  const sent: unknown[] = [];
  const requests: string[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); requests.push(url);
    if (url === WORLD_CHAIN_RPC_URL) return Response.json(rpRegistryReply(String(init?.body), registry).body);
    if (proofContext && init && url.startsWith(proofContextBase)) return proofContext(init);
    if (url.includes("/request/")) return Response.json(encrypted.body);
    if (url.includes("/response/")) {
      const wrapper = JSON.parse(String(init?.body));
      const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(wrapper.iv, "base64") }, encrypted.key, Buffer.from(wrapper.payload, "base64"));
      sent.push(JSON.parse(new TextDecoder().decode(decrypted)));
      return new Response(null, { status: 204 });
    }
    throw new Error("Unexpected request");
  }) as typeof fetch);
  restore = () => mock.mockRestore();
  return { payload, registry, encrypted, sent, requests };
}
test("fetches, decrypts and validates a real-format RP request; encrypts the matching proof response", async () => {
  const f = await fixture();
  const incoming = await loadIDKit("http://localhost" + f.encrypted.query);
  expect(incoming.proof).toEqual(f.payload.proof_request);
  const response = proofResponse();
  await incoming.deliver(JSON.stringify(response), signal());
  expect(f.sent).toEqual([{ proof_response: response }]);
  await incoming.cancel(signal());
  expect(f.sent[1]).toEqual({ error_code: "verification_rejected" });
  await expect(incoming.deliver(JSON.stringify({ ...response, id: "wrong" }), signal())).rejects.toThrow("mismatched");
  await expect(incoming.deliver(JSON.stringify({ ...response, responses: [null] }), signal())).rejects.toThrow("invalid proof response");
  expect(f.sent).toHaveLength(2);
});

test("cancels an oversized bridge response before parsing it", async () => {
  const { encrypted } = await fixture();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(262_144));
      controller.enqueue(Uint8Array.of(1));
    },
    cancel() { cancelled = true; },
  });
  spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(body));
  await expect(loadIDKit("http://localhost" + encrypted.query))
    .rejects.toThrow("bridge response is too large");
  expect(cancelled).toBe(true);
});

test("the public flow accepts Selfie requests but rejects other schemas, mixed alternatives and unsupported requirements", async () => {
  const f = await fixture();
  const incoming = await loadIDKit("http://localhost" + f.encrypted.query);
  expect(publicRequestUnsupportedReason(incoming)).toBeUndefined();
  incoming.proof.proof_requests.push({ identifier: "orb", issuer_schema_id: 1 });
  incoming.proof.constraints = { any: [incoming.proof.proof_requests[0]!.identifier, "orb"] };
  expect(publicRequestUnsupportedReason(incoming)).toContain("Proof of Presence requests only");
  incoming.proof.proof_requests = [{ identifier: "orb", issuer_schema_id: 1 }];
  expect(publicRequestUnsupportedReason(incoming)).toContain("Proof of Presence requests only");
  incoming.proof.proof_requests = [{ identifier: "selfie", issuer_schema_id: 11 }];
  incoming.unsupportedReason = "User presence is not implemented.";
  expect(publicRequestUnsupportedReason(incoming)).toBe(incoming.unsupportedReason);
});
test.each([
  { name: "no callback", payloadUrl: undefined, queryUrl: undefined },
  { name: "an injected query-only callback", payloadUrl: undefined, queryUrl: "https://attacker.example/" },
  { name: "a payload-only callback", payloadUrl: "https://app.example/done", queryUrl: undefined },
  { name: "matching callbacks", payloadUrl: "https://app.example/done", queryUrl: "https://app.example/done" },
])("return navigation uses only the encrypted payload with $name", async ({ payloadUrl, queryUrl }) => {
  const f = await fixture({ returnToUrl: payloadUrl });
  const query = f.encrypted.query + (queryUrl ? `&return_to=${encodeURIComponent(queryUrl)}` : "");
  const incoming = await loadIDKit("http://localhost" + query);
  expect(incoming).not.toBeNull();
  expect(incoming.returnUrl).toBe(payloadUrl);
});
test("conflicting connector and payload callbacks reject the request", async () => {
  const f = await fixture({ returnToUrl: "https://app.example/done" });
  const query = f.encrypted.query + `&return_to=${encodeURIComponent("https://attacker.example/")}`;
  await expect(loadIDKit("http://localhost" + query)).rejects.toThrow("return URLs disagree");
});
test("invalid signer and OPRF binding stop a request before wallet access", async () => {
  const f = await fixture(); f.registry.oprfKeyId = "0x2";
  await expect(loadIDKit("http://localhost" + f.encrypted.query)).rejects.toThrow("OPRF key");
  f.registry.oprfKeyId = "0x1"; f.registry.signer = `0x${"2".repeat(40)}`;
  await expect(loadIDKit("http://localhost" + f.encrypted.query)).rejects.toThrow("signature");
});
test("proof generation revalidates the request and passes its constraints unchanged", async () => {
  const f = await fixture();
  const incoming = await loadIDKit("http://localhost" + f.encrypted.query);
  let serialized = "";
  const wallet = {
    listCredentials: async () => [{ issuerSchemaId: 11n, isExpired: false, expiresAt: BigInt(Math.floor(Date.now()/1000)+3600), genesisIssuedAt: 0n }],
    generateProof: async (json: string) => { serialized = json; return JSON.stringify(proofResponse()); },
    terminate: () => {},
  } as unknown as WalletKit;
  await proveAndDeliver(incoming, wallet, signal());
  expect(JSON.parse(serialized)).toEqual(incoming.proof);
  expect(f.requests.filter(url => url === WORLD_CHAIN_RPC_URL)).toHaveLength(2);
  // The app receives the proof through the bridge, encrypted with the request's key.
  expect(f.sent).toEqual([{ proof_response: proofResponse() }]);
  incoming.unsupportedReason = "User presence required";
  serialized = "";
  await expect(proveAndDeliver(incoming, wallet, signal())).rejects.toThrow("User presence required");
  expect(serialized).toBe("");
  expect(f.sent).toHaveLength(1);
});
test("connector defaults to wld and rejects unknown or repeated types", async () => {
  const { encrypted } = await fixture();
  const href = "http://localhost/verify" + encrypted.query;
  expect(parseConnector(href)?.type).toBe("wld");
  expect((await loadIDKit(href + "&t=wld")).type).toBe("wld");
  for (const suffix of ["&t=", "&t=other", "&t=deepface&t=wld", "&t=deepface&return_to=zoom"]) {
    expect(() => parseConnector(href + suffix)).toThrow();
  }
});

test("DeepFace rejects the production bridge before consuming the request", async () => {
  const f = await fixture();
  const href = "http://localhost/verify" + f.encrypted.query.replace("staging-bridge", "bridge") + "&t=deepface";
  await expect(routeRequest(href, signal(), () => {})).rejects.toThrow("staging");
  expect(f.requests).toEqual([]);
});

test("production leaves even staging DeepFace links unconsumed", async () => {
  const f = await fixture();
  const previous = process.env.VITE_APP_ENV;
  try {
    process.env.VITE_APP_ENV = "production";
    const href = "http://localhost/verify" + f.encrypted.query + "&t=deepface";
    await expect(routeRequest(href, signal(), () => {})).rejects.toThrow("staging");
    expect(f.requests).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.VITE_APP_ENV;
    else process.env.VITE_APP_ENV = previous;
  }
});

const legacyImage = {
  image_url: "https://example.invalid/frame",
  image_sha256: "ab".repeat(32),
  encryption: { alg: "aes-256-gcm", key: "A".repeat(43) + "=", iv: "A".repeat(16) },
};
const metadata = { created_at: "2026-12-14T10:00:00Z", expires_at: "2026-12-14T10:05:00Z", device_name: "Desktop" };
const linking = { version: 1, token: "A".repeat(43), expires_at: metadata.expires_at };
const legacyOrb = { identifier: "proof_of_human", issuer_schema_id: 1 };
const legacySelfie = { identifier: "selfie", issuer_schema_id: 11 };

test.each([true, false])("decrypts a Selfie-eligible DeepFace request with legacy image = %p", async withImage => {
  const payload = await signedDeepFaceRequest();
  if (!withImage) payload.proof_request.proof_requests.shift();
  const appId = payload.world_id_proof.app_id;
  const envelope = withImage ? {
    ...payload, certificate_lifetime_seconds: 3600, account_linking: linking, request_metadata: metadata,
    challenges: [{ type: "face_image", data: legacyImage }],
    world_id_proof: { ...payload.world_id_proof, constraints: { any: [legacyOrb, legacySelfie] } },
  } : payload;
  const f = await fixture({ envelope, proofContext: init => {
    expect(init).toMatchObject({ method: "POST", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store" });
    expect(JSON.parse(String(init.body))).toEqual({ environment: "staging" });
    return Response.json({ app_id: appId, rp_id: payload.proof_request.rp_id, name: "Example" });
  } });
  const href = "http://localhost/verify" + f.encrypted.query + "&t=deepface";
  const incoming = await routeRequest(href, signal(), () => {});
  expect(incoming).toEqual({ type: "deepface", appId, proof: payload.proof_request });
  expect(f.requests).toEqual([
    expect.stringContaining("staging-bridge.worldcoin.org/request/"), WORLD_CHAIN_RPC_URL, proofContextBase + appId,
  ]);
  expect(f.sent).toEqual([]);
});

test.each([
  ["another app", { app_id: `app_${"2".repeat(32)}` }],
  ["another RP", { rp_id: "rp_0000000000000002" }],
] as const)("DeepFace rejects a valid signature when the Portal returns %s", async (_, change) => {
  const envelope = await signedDeepFaceRequest();
  const f = await fixture({ envelope, proofContext: () => Response.json({
    app_id: envelope.world_id_proof.app_id, rp_id: envelope.proof_request.rp_id, ...change,
  }) });
  await expect(routeRequest("http://localhost/verify" + f.encrypted.query + "&t=deepface", signal(), () => {}))
    .rejects.toThrow("app and registered RP do not match");
  expect(f.sent).toEqual([]);
});

test.each([
  ["malformed request", () => Response.json({ code: "invalid_request", detail: "private" }, { status: 400 }), "HTTP 400", "MalformedRequest", 400],
  ["unregistered", () => Response.json({ code: "not_registered" }, { status: 400 }), "HTTP 400", "AppNotRegistered", 400],
  ["inactive RP", () => Response.json({ code: "rp_not_active" }, { status: 400 }), "HTTP 400", "InactiveRP", 400],
  ["unknown rejection", () => Response.json({ code: "private" }, { status: 400 }), "HTTP 400", "RequestRejected", 400],
  ["empty rejection", () => new Response(null, { status: 400 }), "HTTP 400", "RequestRejected", 400],
  ["rate limited", () => new Response(null, { status: 429 }), "HTTP 429", "RateLimited", 429],
  ["unavailable", () => new Response(null, { status: 503 }), "HTTP 503", "PortalUnavailable", 503],
  ["server error", () => new Response(null, { status: 500 }), "HTTP 500", "PortalServerError", 500],
  ["timed out", () => { throw new DOMException("lookup timed out", "TimeoutError"); }, "lookup timed out", "TimeoutError", undefined],
  ["network failure", () => { throw new TypeError("private"); }, "private", "RequestFailed", undefined],
  ["missing RP", () => Response.json({ app_id: `app_${"1".repeat(32)}` }), "invalid proof context", "InvalidProofContext", 200],
  ["oversized", () => Response.json({ name: "x".repeat(16384) }), "size limit", "InvalidProofContext", 200],
] as const)("DeepFace fails closed and logs a bounded category for %s", async (_, proofContext, message, name, status) => {
  const f = await fixture({ envelope: await signedDeepFaceRequest(), proofContext });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(routeRequest("http://localhost/verify" + f.encrypted.query + "&t=deepface", signal(), () => {}))
      .rejects.toThrow(message);
    expect(warn.mock.calls).toEqual([["rp_lookup_failed", {
      dependency: "developer_portal", environment: "staging", name, ...(status === undefined ? {} : { status }),
    }]]);
    expect(f.sent).toEqual([]);
  } finally {
    warn.mockRestore();
  }
});

test("cancelling a DeepFace request aborts its proof-context lookup", async () => {
  const controller = new AbortController();
  const f = await fixture({ envelope: await signedDeepFaceRequest(), proofContext: init => {
    controller.abort(new DOMException("left the page", "AbortError"));
    expect(init.signal?.aborted).toBe(true);
    return Response.json({});
  } });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(routeRequest("http://localhost/verify" + f.encrypted.query + "&t=deepface", controller.signal, () => {}))
      .rejects.toThrow("left the page");
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("DeepFace rejects mismatched envelopes, unsupported policies and challenge substitution before registry access", async () => {
  const payload = await signedDeepFaceRequest();
  const proof = payload.proof_request;
  const [orb, selfie] = proof.proof_requests;
  const f = await fixture();
  const href = "http://localhost/verify" + f.encrypted.query + "&t=deepface";
  for (const change of [
    { type: "wld" }, { proof_request: undefined }, { id: crypto.randomUUID() },
    { require_user_presence: true }, { challenges: [{ type: "unknown", data: {} }] },
    { world_id_proof: { ...payload.world_id_proof, signal: "different" } },
    { world_id_proof: { ...payload.world_id_proof, app_id: "app_../invalid" } },
    ...[
      { proof_type: "uniqueness" }, { version: 2 }, { session_id: "session" }, { challenge_hash: proof.action },
      { strictness: 2 }, { return_live_capture: false }, { proof_requests: [orb] }, { proof_requests: [selfie, selfie] },
      { proof_requests: [{ ...selfie, identifier: "poh" }] }, { proof_requests: [{ ...selfie, signal: "0x00" }] },
      { action: "0x03" + "00".repeat(31) }, { nonce: "0x" + "ff".repeat(32) }, { expires_at: proof.created_at },
    ].map(fields => ({ proof_request: { ...proof, ...fields } })),
  ]) {
    f.encrypted.body = (await encryptedRequest({ ...payload, ...change })).body;
    await expect(routeRequest(href, signal(), () => {})).rejects.toThrow(/DeepFace|expired/);
  }
  expect(f.requests).not.toContain(WORLD_CHAIN_RPC_URL);
});

test("malformed legacy fields stop a DeepFace request before registry or image access", async () => {
  const payload = await signedDeepFaceRequest();
  const f = await fixture();
  const href = "http://localhost/verify" + f.encrypted.query + "&t=deepface";
  for (const change of [
    { account_linking: { ...linking, token: "A".repeat(42) + "B" } },
    { account_linking: { ...linking, version: 2 } },
    { request_metadata: { ...metadata, expires_at: metadata.created_at } },
    { request_metadata: { ...metadata, device_name: " " } },
    { request_metadata: { ...metadata, extra: true } },
    ...[[legacySelfie], [legacyOrb, legacyOrb]].map(any => ({
      world_id_proof: { ...payload.world_id_proof, constraints: { any } },
    })),
    ...[
      { image_url: "invalid" }, { image_sha256: "invalid" },
      { encryption: { ...legacyImage.encryption, key: "AA==" } },
      { encryption: { ...legacyImage.encryption, iv: "invalid" } },
      { encryption: { ...legacyImage.encryption, alg: "aes-128-gcm" } },
    ].map(fields => ({ challenges: [{ type: "face_image", data: { ...legacyImage, ...fields } }] })),
  ]) {
    f.encrypted.body = (await encryptedRequest({ ...payload, ...change })).body;
    await expect(routeRequest(href, signal(), () => {})).rejects.toThrow("Invalid or unsupported DeepFace request");
  }
  expect(f.requests.every(url => url.startsWith("https://staging-bridge.worldcoin.org/request/"))).toBe(true);
});

test("DeepFace verifies the registered RP signature and OPRF key", async () => {
  const payload = await signedDeepFaceRequest();
  const f = await fixture({ envelope: payload });
  const href = "http://localhost/verify" + f.encrypted.query + "&t=deepface";
  f.registry.signer = `0x${"2".repeat(40)}`;
  await expect(routeRequest(href, signal(), () => {})).rejects.toThrow("signature");
  f.registry.oprfKeyId = "0x2";
  await expect(routeRequest(href, signal(), () => {})).rejects.toThrow("OPRF key");
  expect(f.requests.some(url => url.startsWith(proofContextBase))).toBe(false);
});

test("connector preserves unpadded keys, bridge defaults, Zoom attribution and normalized callbacks", () => {
  const url = new URL("https://example.com/verify?i=00000000-0000-0000-0000-000000000001&entry_point=qr_code");
  url.searchParams.set("k", "A".repeat(43));
  url.searchParams.set("return_to", "https://EXAMPLE.com");
  const parsed = parseConnector(url.href);
  expect(parsed?.key).toEqual(new Uint8Array(32));
  expect(parsed?.bridgeUrl).toBe("https://bridge.worldcoin.org");
  expect(parsed?.returnUrl).toBe("https://example.com/");
  url.searchParams.set("b", "https://staging-bridge.worldcoin.org/");
  url.searchParams.set("return_to", "");
  expect(parseConnector(url.href)?.bridgeUrl).toBe("https://staging-bridge.worldcoin.org");
  expect(parseConnector(url.href)?.returnUrl).toBeUndefined();
});

test("connector rejects unofficial bridges, duplicates, malformed keys and unsafe callbacks", async () => {
  const { payload } = await signedRequest();
  const { query } = await encryptedRequest(payload);
  const url = new URL("http://localhost" + query);
  for (const name of ["i", "k", "b", "t", "return_to"]) {
    const duplicate = new URL(url);
    duplicate.searchParams.append(name, "value");
    duplicate.searchParams.append(name, "other");
    expect(() => parseConnector(duplicate.href)).toThrow("Duplicate connector parameters");
  }
  for (const [name, value] of [
    ["i", "bad"], ["b", "https://evil.example"], ["k", "A".repeat(44)], ["k", "A".repeat(42) + "=="],
    ["k", "!".repeat(43)], ["return_to", "javascript:alert(1)"], ["return_to", "http://example.com"],
    ["return_to", "https://user:pass@example.com"], ["return_to", "https://example.com/" + "a".repeat(2048)],
  ]) {
    const invalid = new URL(url);
    invalid.searchParams.set(name, value);
    expect(() => parseConnector(invalid.href)).toThrow("Invalid World ID connector link");
  }
  expect(() => returnUrl("https://user:pass@example.com")).toThrow();
  expect(returnUrl("http://localhost:3000/done")).toBe("http://localhost:3000/done");
});
test("payload validation rejects expiry, misleading action and malformed nested requirements", async () => {
  const { payload } = await signedRequest();
  expect(() => parsePayload(JSON.stringify(payload))).not.toThrow();
  expect(() => parsePayload(JSON.stringify({ ...payload, environment: "production" }))).toThrow();
  expect(() => parsePayload(JSON.stringify({ ...payload, action: "another-action" }))).toThrow();
  expect(() => parsePayload(JSON.stringify({ ...payload, return_to_url: 4 }))).toThrow();
  for (const overrides of [{ expires_at: 1 }, { constraints: "unknown" }, { constraints: { any: [] } }, { constraints: { all: ["credential"], extra: true } }]) {
    expect(() => parsePayload(JSON.stringify({ ...payload, proof_request: { ...payload.proof_request, ...overrides } }))).toThrow();
  }
});

test("payload schemas preserve nullish fields and additive RP metadata", async () => {
  const { payload } = await signedRequest();
  const wire = {
    ...payload,
    require_user_presence: false,
    identity_attributes: null,
    return_to_url: "",
    extension: { version: 2 },
    proof_request: {
      ...payload.proof_request,
      session_id: undefined,
      extension: { nested: true },
      proof_requests: [{
        ...payload.proof_request.proof_requests[0],
        signal: null, genesis_issued_at_min: null, expires_at_min: null,
        extension: ["retained"],
      }],
    },
  };
  for (const input of [
    wire,
    { ...wire, identity_attributes: undefined, proof_request: { ...wire.proof_request, session_id: null, constraints: null } },
    { ...wire, identity_attributes: [{ nested: [false, null, 3, ""] }], proof_request: { ...wire.proof_request, constraints: undefined } },
  ]) {
    const json = JSON.stringify(input);
    expect(parsePayload(json)).toStrictEqual(JSON.parse(json));
  }
});

test("payload schemas retain UTF-16 string limits and bounded integer requirements", async () => {
  const { payload } = await signedRequest();
  for (const length of [512, 513]) {
    const action = "😀".repeat(length);
    const signedAction = `0x${(BigInt(keccak256(stringToHex(action))) >> 8n).toString(16).padStart(64, "0")}`;
    const json = JSON.stringify({ ...payload, action, proof_request: { ...payload.proof_request, action: signedAction } });
    if (length === 512) expect(() => parsePayload(json)).not.toThrow();
    else expect(() => parsePayload(json)).toThrow("Malformed World ID request metadata.");
  }
  for (const length of [64, 65]) {
    const json = JSON.stringify({ ...payload, proof_request: { ...payload.proof_request, id: "😀".repeat(length) } });
    if (length === 64) expect(() => parsePayload(json)).not.toThrow();
    else expect(() => parsePayload(json)).toThrow("Malformed World ID request metadata.");
  }
  for (const requirement of [
    { identifier: "credential", issuer_schema_id: Number.MAX_SAFE_INTEGER + 1 },
    { identifier: "credential", issuer_schema_id: -1 },
    { identifier: "credential", issuer_schema_id: 1.5 },
    { identifier: "credential", issuer_schema_id: 11, signal: "0x" + "ab".repeat(2049) },
    { identifier: "credential", issuer_schema_id: 11, expires_at_min: -1 },
  ]) {
    expect(() => parsePayload(JSON.stringify({ ...payload, proof_request: { ...payload.proof_request, proof_requests: [requirement] } })))
      .toThrow("Malformed credential requirement.");
  }
  const duplicate = Array(2).fill(payload.proof_request.proof_requests[0]);
  expect(() => parsePayload(JSON.stringify({ ...payload, proof_request: { ...payload.proof_request, proof_requests: duplicate } })))
    .toThrow("Malformed credential requirement.");
});

test("constraint validation enforces node and depth budgets before descending", async () => {
  const { payload } = await signedRequest();
  const parse = (constraints: unknown) => parsePayload(JSON.stringify({ ...payload, proof_request: { ...payload.proof_request, constraints } }));
  expect(() => parse({ all: Array(63).fill("credential") })).not.toThrow();
  expect(() => parse({ all: Array(64).fill("credential") })).toThrow("Credential constraints exceed supported limits.");
  let constraints: unknown = "credential";
  for (let depth = 1; depth <= 100; depth++) {
    constraints = { any: [constraints] };
    if (depth === 8) expect(() => parse(constraints)).not.toThrow();
    if (depth === 9 || depth === 100) expect(() => parse(constraints)).toThrow("Credential constraints exceed supported limits.");
  }
  expect(() => parse({ all: ["credential"], metadata: true })).toThrow("Invalid credential constraints.");
});

test("payload schema failures keep the existing error precedence and field messages", async () => {
  const { payload } = await signedRequest();
  for (const [change, message] of [
    [{ proof_request: { ...payload.proof_request, version: 2 }, app_id: null }, "Only World ID 4.0 uniqueness requests"],
    [{ action: "misleading", proof_request: { ...payload.proof_request, proof_requests: [] } }, "The displayed action does not match the signed action."],
    [{ proof_request: { ...payload.proof_request, proof_requests: [] } }, "Invalid credential requirements."],
    [{ proof_request: { ...payload.proof_request, proof_requests: Array(33).fill(null) } }, "Invalid credential requirements."],
    [{ require_user_presence: null }, "Invalid user presence requirement."],
    [{ identity_attributes: {} }, "Invalid identity attribute requirements."],
    [{ return_to_url: null }, "Invalid return URL."],
  ] as const) {
    expect(() => parsePayload(JSON.stringify({ ...payload, ...change }))).toThrow(message);
  }
});

/** Scripted World Chain RPC answers for one signed request. */
async function registryFixture() {
  const f = await fixture();
  const answer = spyOn(globalThis, "fetch");
  const registries: string[] = [];
  const found = (async (_input, init) => {
    const { registry, body } = rpRegistryReply(String(init?.body), f.registry);
    registries.push(registry);
    return Response.json(body);
  }) as typeof fetch;
  const failing = (response: () => Response) => (async _input => response()) as typeof fetch;
  const validate = (cancel = signal()) => validateSignature(f.payload.proof_request, cancel, "staging");
  return { f, answer, registries, found, failing, validate };
}

test("an RP is read from the environment's registry, retrying only transient failures", async () => {
  const { f, answer, registries, found, failing, validate } = await registryFixture();
  const unavailable = failing(() => new Response("unavailable", { status: 503 }));

  answer.mockImplementationOnce(unavailable)
    .mockImplementationOnce((async (_input): Promise<Response> => { throw new TypeError("network down"); }) as typeof fetch)
    .mockImplementation(found);
  await validate();
  expect(answer).toHaveBeenCalledTimes(3);
  expect(registries).toEqual([ENVIRONMENTS.staging.rpRegistry]);

  // JSON-RPC "limit exceeded" is transient; a rejected request and an inactive RP are not.
  answer.mockClear();
  answer.mockImplementationOnce(failing(() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "limit exceeded" } })))
    .mockImplementation(found);
  await validate();
  expect(answer).toHaveBeenCalledTimes(2);
  for (const permanent of [
    failing(() => new Response("bad request", { status: 400 })),
    failing(() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } })),
    failing(() => Response.json({ jsonrpc: "2.0", id: 1, result: "not hex" })),
  ]) {
    answer.mockClear();
    answer.mockImplementation(permanent);
    await expect(validate()).rejects.toThrow("Could not validate this RP");
    expect(answer).toHaveBeenCalledTimes(1);
  }
  answer.mockClear();
  f.registry.active = false;
  answer.mockImplementation(found);
  await expect(validate()).rejects.toThrow("Could not validate this RP");
  expect(answer).toHaveBeenCalledTimes(1);

  answer.mockClear();
  answer.mockImplementation(unavailable);
  await expect(validate()).rejects.toThrow("Could not validate this RP");
  expect(answer).toHaveBeenCalledTimes(3);
});

test("a rate-limited registry read waits before it retries", async () => {
  const { answer, found, failing, validate } = await registryFixture();

  // The browser cannot read Retry-After from the public RPC, so the wait is fixed.
  answer.mockImplementationOnce(failing(() => new Response("slow down", { status: 429 }))).mockImplementation(found);
  const limited = performance.now();
  await validate();
  expect(performance.now() - limited).toBeGreaterThanOrEqual(1_000);
  expect(answer).toHaveBeenCalledTimes(2);

  // Where the header is readable, the retry comes no sooner than the server allows.
  answer.mockClear();
  const retryAt = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 1_000);
  answer.mockImplementationOnce(failing(() => new Response("slow down", { status: 503, headers: { "Retry-After": retryAt.toUTCString() } })))
    .mockImplementation(found);
  await validate();
  expect(Date.now()).toBeGreaterThanOrEqual(retryAt.getTime());
  expect(answer).toHaveBeenCalledTimes(2);
}, 15_000);

test("a cancelled registry read never starts, and one in flight is aborted", async () => {
  const { answer, validate } = await registryFixture();
  const cancelled = new AbortController();
  cancelled.abort(new DOMException("left the page", "AbortError"));
  await expect(validate(cancelled.signal)).rejects.toThrow("left the page");
  expect(answer).not.toHaveBeenCalled();

  const leaving = new AbortController();
  let fetchSignal: AbortSignal | undefined;
  answer.mockImplementation(((_input, init) => new Promise<Response>((_resolve, reject) => {
    fetchSignal = init?.signal ?? undefined;
    fetchSignal?.addEventListener("abort", () => reject(fetchSignal!.reason));
    leaving.abort(new DOMException("left the page", "AbortError"));
  })) as typeof fetch);
  await expect(validate(leaving.signal)).rejects.toThrow("left the page");
  expect(fetchSignal?.aborted).toBe(true);
  expect(answer).toHaveBeenCalledTimes(1);
});

test("production accepts only production payloads and verifies the RP in the production registry", async () => {
  const { payload, registry } = await signedRequest();
  const json = (environment: string) => JSON.stringify({ ...payload, environment });
  expect(() => parsePayload(json("production"), "production")).not.toThrow();
  for (const environment of ["staging", "sandbox", "unknown"]) {
    expect(() => parsePayload(json(environment), "production")).toThrow("production requests only");
  }
  expect(() => parsePayload(json("sandbox"), "staging")).not.toThrow();
  expect(() => parsePayload(json("production"), "staging")).toThrow("staging requests only");
  const mock = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    expect(String(input)).toBe(WORLD_CHAIN_RPC_URL);
    const reply = rpRegistryReply(String(init?.body), registry);
    expect(reply.registry).toBe(ENVIRONMENTS.production.rpRegistry);
    return Response.json(reply.body);
  }) as typeof fetch);
  restore = () => mock.mockRestore();
  await validateSignature(payload.proof_request, signal(), "production");
  expect(mock).toHaveBeenCalledTimes(1);
});
