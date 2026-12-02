import { expect, test } from "bun:test";
import { CONSENT_KEY, createConsentClient } from "../lib/consent";
import { TELEMETRY_SEEDS_KEY } from "../lib/telemetry-seeds";

const DAY_MS = 24 * 60 * 60 * 1000;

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

test("consent is unset by default and denied under Global Privacy Control", async () => {
  const { storage } = memoryStorage();
  expect(await createConsentClient(() => storage, () => false).read()).toBe("unset");
  expect(await createConsentClient(() => storage, () => true).read()).toBe("denied");
});

test("a saved choice holds only the choice, version and time, and is read back over GPC", async () => {
  const { items, storage } = memoryStorage();
  const client = createConsentClient(() => storage, () => true, () => 1_000);
  expect(await client.save("granted")).toBe("granted");
  expect(JSON.parse(items.get(CONSENT_KEY)!)).toEqual({ choice: "granted", version: "v1", at: 1_000 });
  expect(await client.read()).toBe("granted");
});

test("old versions, expired, malformed or unknown values read as unset", async () => {
  const now = 200 * DAY_MS;
  const read = (value: string) => createConsentClient(() => memoryStorage({ [CONSENT_KEY]: value }).storage, () => false, () => now).read();
  expect(await read(JSON.stringify({ choice: "granted", version: "v0", at: now }))).toBe("unset");
  expect(await read(JSON.stringify({ choice: "granted", version: "v1", at: now - 181 * DAY_MS }))).toBe("unset");
  expect(await read(JSON.stringify({ choice: "yes", version: "v1", at: now }))).toBe("unset");
  expect(await read("{")).toBe("unset");
  expect(await read("null")).toBe("unset");
  expect(await read(JSON.stringify({ choice: "denied", version: "v1", at: now - 179 * DAY_MS }))).toBe("denied");
});

test("blocked storage rejects so the app can ask again or show a save error", async () => {
  const blocked = () => { throw new DOMException("blocked", "SecurityError"); };
  const client = createConsentClient(blocked, () => false);
  await expect(client.read()).rejects.toThrow("blocked");
  await expect(client.save("denied")).rejects.toThrow("blocked");
});

test("telemetry seeds are deleted when consent is denied, unset or expired, and kept while granted", async () => {
  const now = 200 * DAY_MS;
  const seeds = JSON.stringify({ version: 1, debugReport: { 11: "01".repeat(32) } });
  const stored = (consent: object) => memoryStorage({ [CONSENT_KEY]: JSON.stringify(consent), [TELEMETRY_SEEDS_KEY]: seeds });

  const granted = stored({ choice: "granted", version: "v1", at: now });
  expect(await createConsentClient(() => granted.storage, () => false, () => now).read()).toBe("granted");
  expect(granted.items.get(TELEMETRY_SEEDS_KEY)).toBe(seeds);

  const gpcDenied = memoryStorage({ [TELEMETRY_SEEDS_KEY]: seeds });
  expect(await createConsentClient(() => gpcDenied.storage, () => true, () => now).read()).toBe("denied");
  expect(gpcDenied.items.has(TELEMETRY_SEEDS_KEY)).toBe(false);

  for (const consent of [
    { choice: "denied", version: "v1", at: now },
    { choice: "granted", version: "v1", at: now - 181 * DAY_MS },
    { choice: "granted", version: "v0", at: now },
  ]) {
    const { items, storage } = stored(consent);
    expect(await createConsentClient(() => storage, () => false, () => now).read()).not.toBe("granted");
    expect(items.has(TELEMETRY_SEEDS_KEY)).toBe(false);
  }

  const { items, storage } = memoryStorage({ [TELEMETRY_SEEDS_KEY]: seeds });
  const client = createConsentClient(() => storage, () => false, () => now);
  await client.save("granted");
  expect(items.get(TELEMETRY_SEEDS_KEY)).toBe(seeds);
  await client.save("denied");
  expect(items.has(TELEMETRY_SEEDS_KEY)).toBe(false);
});

test("a denial is saved even when the telemetry seeds cannot be deleted, and the save reports it", async () => {
  const { items, storage } = memoryStorage();
  storage.removeItem = () => { throw new DOMException("blocked", "SecurityError"); };
  await expect(createConsentClient(() => storage, () => false).save("denied")).rejects.toThrow("blocked");
  expect(JSON.parse(items.get(CONSENT_KEY)!).choice).toBe("denied");
});
