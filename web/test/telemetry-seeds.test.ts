import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { CONSENT_KEY, CONSENT_VERSION, createConsentClient, type ConsentState } from "../lib/consent";
import { createTelemetrySeeds, debugReportId, deleteTelemetrySeeds, TELEMETRY_SEEDS_KEY } from "../lib/telemetry-seeds";

const SEED_ONE = "00".repeat(31) + "01";
const SEED_TWO = "00".repeat(31) + "02";
const ID_ONE = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const ID_TWO = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const CURVE_ORDER = "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";

let warn: ReturnType<typeof spyOn>;
beforeEach(() => { warn = spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => warn.mockRestore());

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    storage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    } as Storage,
  };
}

function seeds(state: ConsentState, storage: Storage, seed = SEED_TWO) {
  let draws = 0;
  const client = createTelemetrySeeds({ current: () => state }, () => storage, bytes => {
    draws++;
    bytes.set(Uint8Array.from(seed.match(/../g)!, byte => parseInt(byte, 16)));
    return bytes;
  });
  return { client, draws: () => draws };
}

const stored = (debugReport: Record<string, unknown>, extra: object = {}) => JSON.stringify({ version: 1, debugReport, ...extra });

test("the debug report id is the compressed secp256k1 public key of the seed", async () => {
  expect(await debugReportId(SEED_ONE)).toBe(ID_ONE);
  expect(await debugReportId(SEED_TWO)).toBe(ID_TWO);
});

test("without granted consent no seed is read or created", async () => {
  for (const state of ["unset", "denied"] as const) {
    const { items, storage } = memoryStorage();
    const { client, draws } = seeds(state, storage);
    expect(await client.faceDebugReportId()).toBeUndefined();
    expect(items.size).toBe(0);
    expect(draws()).toBe(0);
  }
});

test("consent denied while the id is being prepared leaves no seed", async () => {
  const { items, storage } = memoryStorage();
  const consent = createConsentClient(() => storage, () => false);
  await consent.save("granted");
  const pending = createTelemetrySeeds(consent, () => storage).faceDebugReportId();
  await consent.save("denied");
  expect(await pending).toBeUndefined();
  expect(items.has(TELEMETRY_SEEDS_KEY)).toBe(false);
});

test("consent denied in another tab right after the seed is written removes it", async () => {
  const { items, storage } = memoryStorage();
  const consent = createConsentClient(() => storage, () => false);
  await consent.save("granted");
  const setItem = storage.setItem;
  storage.setItem = (key, value) => {
    setItem(key, value);
    // The other tab's denial lands between this tab's consent check and its next read.
    if (key === TELEMETRY_SEEDS_KEY) setItem(CONSENT_KEY, JSON.stringify({ choice: "denied", version: CONSENT_VERSION, at: Date.now() }));
  };
  expect(await createTelemetrySeeds(consent, () => storage).faceDebugReportId()).toBeUndefined();
  expect(items.has(TELEMETRY_SEEDS_KEY)).toBe(false);
});

test("the seed is read and created inside the cross-tab lock", async () => {
  const { items, storage } = memoryStorage();
  const consent = { current: (): ConsentState => "granted" };
  const pending: (() => void)[] = [];
  const lock = <T,>(create: () => T) => new Promise<T>(resolve => pending.push(() => resolve(create())));
  const first = createTelemetrySeeds(consent, () => storage, bytes => bytes.fill(1), lock).faceDebugReportId();
  const second = createTelemetrySeeds(consent, () => storage, bytes => bytes.fill(2), lock).faceDebugReportId();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(items.size).toBe(0);
  for (const grant of pending.splice(0)) grant();
  const [a, b] = await Promise.all([first, second]);
  expect(a).toBeDefined();
  expect(b).toBe(a);
  expect(JSON.parse(items.get(TELEMETRY_SEEDS_KEY)!).debugReport[11]).toBe("01".repeat(32));
});

test("granted consent creates the Selfie Check seed once and reuses it", async () => {
  const { items, storage } = memoryStorage();
  const { client, draws } = seeds("granted", storage);
  expect(await client.faceDebugReportId()).toBe(ID_TWO);
  expect(JSON.parse(items.get(TELEMETRY_SEEDS_KEY)!)).toEqual({ version: 1, debugReport: { 11: SEED_TWO } });
  expect(await client.faceDebugReportId()).toBe(ID_TWO);
  expect(draws()).toBe(1);
});

test("an existing seed is used as is, and fields this app does not use are kept", async () => {
  const value = stored({ 11: SEED_ONE, 12: SEED_TWO }, { tdp: { 11: SEED_TWO } });
  const { items, storage } = memoryStorage({ [TELEMETRY_SEEDS_KEY]: value });
  const { client, draws } = seeds("granted", storage);
  expect(await client.faceDebugReportId()).toBe(ID_ONE);
  expect(items.get(TELEMETRY_SEEDS_KEY)).toBe(value);
  expect(draws()).toBe(0);
});

test("an invalid Selfie Check seed is replaced and the other fields are kept", async () => {
  for (const invalid of ["00".repeat(31) + "0A", "01", "00".repeat(32), CURVE_ORDER, 7, null]) {
    const { items, storage } = memoryStorage({ [TELEMETRY_SEEDS_KEY]: stored({ 11: invalid, 12: "kept" }, { tdp: "kept" }) });
    expect(await seeds("granted", storage).client.faceDebugReportId()).toBe(ID_TWO);
    expect(JSON.parse(items.get(TELEMETRY_SEEDS_KEY)!)).toEqual({ version: 1, debugReport: { 11: SEED_TWO, 12: "kept" }, tdp: "kept" });
  }
});

test("unreadable or unknown-version content is replaced", async () => {
  for (const corrupt of ["{", "null", "[]", JSON.stringify({ version: 2, debugReport: { 11: SEED_ONE } }), JSON.stringify({ version: 1, debugReport: [] })]) {
    const { items, storage } = memoryStorage({ [TELEMETRY_SEEDS_KEY]: corrupt });
    expect(await seeds("granted", storage).client.faceDebugReportId()).toBe(ID_TWO);
    expect(JSON.parse(items.get(TELEMETRY_SEEDS_KEY)!)).toEqual({ version: 1, debugReport: { 11: SEED_TWO } });
  }
});

test("blocked storage or unreadable consent gives no id instead of failing", async () => {
  const blocked = () => { throw new DOMException("blocked", "SecurityError"); };
  expect(await createTelemetrySeeds({ current: () => "granted" }, blocked).faceDebugReportId()).toBeUndefined();
  expect(await createTelemetrySeeds({ current: () => { throw new DOMException("blocked", "SecurityError"); } }).faceDebugReportId()).toBeUndefined();

  const { items, storage } = memoryStorage();
  storage.setItem = blocked;
  expect(await seeds("granted", storage).client.faceDebugReportId()).toBeUndefined();
  expect(items.size).toBe(0);
  expect(warn).toHaveBeenCalledWith("telemetry_seed_unavailable", { reason: "SecurityError" });
});

test("a generated seed outside the curve order is not stored", async () => {
  const { items, storage } = memoryStorage();
  expect(await seeds("granted", storage, "00".repeat(32)).client.faceDebugReportId()).toBeUndefined();
  expect(items.size).toBe(0);
});

test("deleting removes every telemetry seed", () => {
  const { items, storage } = memoryStorage({ [TELEMETRY_SEEDS_KEY]: stored({ 11: SEED_ONE }), other: "kept" });
  deleteTelemetrySeeds(() => storage);
  expect([...items.keys()]).toEqual(["other"]);
});
