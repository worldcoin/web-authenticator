import type { LocalConsentClient } from "./consent";

// Telemetry seeds are random per-browser secrets, one per credential type, keyed by issuer schema
// id. A debug report is filed under the seed's compressed secp256k1 public key, so reports from one
// browser can be grouped without carrying any account or wallet identifier. The stored JSON uses
// the same format as other World ID authenticators so seeds can be moved between them; fields this
// app does not use are preserved on write.
//
// Seeds are analytics identifiers: they exist only while analytics consent is granted. The consent
// client deletes them whenever it reads or saves any other state.
export const TELEMETRY_SEEDS_KEY = "wid_telemetry_seeds";

/** Selfie Check, the only credential type this authenticator issues. */
export const FACE_ISSUER_SCHEMA_ID = 11;

const SEED_BYTES = 32;
const SEED_PATTERN = /^[0-9a-f]{64}$/;

interface StoredSeeds {
  version: 1;
  debugReport: Record<string, unknown>;
  [field: string]: unknown;
}

export interface TelemetrySeeds {
  /**
   * The Selfie Check debug report id, creating its seed on first use. Undefined when analytics
   * consent is not granted or storage is unavailable; callers then send no debug report.
   */
  faceDebugReportId(): Promise<string | undefined>;
}

type Random = (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;
type Curve = typeof import("@noble/curves/secp256k1").secp256k1;

// Storage is resolved per call: reading `window.localStorage` itself throws when storage is blocked.
export function createTelemetrySeeds(
  consent: Pick<LocalConsentClient, "current">,
  storage = () => window.localStorage,
  random: Random = bytes => crypto.getRandomValues(bytes),
): TelemetrySeeds {
  return {
    faceDebugReportId: async () => {
      try {
        if (consent.current() !== "granted") return undefined;
        const curve = await loadCurve();
        // Consent can change while the curve loads. Check it again with no await before the write,
        // so a denial in this tab always runs before or after the whole get-or-create.
        if (consent.current() !== "granted") return undefined;
        const seed = getOrCreateSeed(curve, storage(), FACE_ISSUER_SCHEMA_ID, random);
        // Another tab can deny between that check and the write; reading any other state deletes the seed.
        if (consent.current() !== "granted") return undefined;
        return publicKeyHex(curve, seed);
      } catch (error) {
        // eslint-disable-next-line no-console -- Only the failure class; the seed never leaves storage.
        console.warn("telemetry_seed_unavailable", { reason: error instanceof Error ? error.name : "unknown" });
        return undefined;
      }
    },
  };
}

export function deleteTelemetrySeeds(storage: () => Storage): void {
  storage().removeItem(TELEMETRY_SEEDS_KEY);
}

/** The 33-byte compressed secp256k1 public key of `seed`, as 66 lowercase hex characters. */
export async function debugReportId(seed: string): Promise<string> {
  return publicKeyHex(await loadCurve(), seed);
}

// Loaded on first use so the curve stays out of the initial bundle for visitors without consent.
async function loadCurve(): Promise<Curve> {
  return (await import("@noble/curves/secp256k1")).secp256k1;
}

function publicKeyHex(curve: Curve, seed: string): string {
  return toHex(curve.getPublicKey(seed, true));
}

function getOrCreateSeed(curve: Curve, store: Storage, issuerSchemaId: number, random: Random): string {
  const isSeed = (value: unknown): value is string =>
    typeof value === "string" && SEED_PATTERN.test(value) && curve.utils.isValidPrivateKey(value);
  const stored = parse(store.getItem(TELEMETRY_SEEDS_KEY));
  const existing = stored?.debugReport[issuerSchemaId];
  if (isSeed(existing)) return existing;

  const seed = toHex(random(new Uint8Array(SEED_BYTES)));
  // A valid seed must be a nonzero scalar below the curve order; random bytes miss with probability ~2^-128.
  if (!isSeed(seed)) throw new Error("Generated telemetry seed is out of range");
  // Unreadable or unknown-version content is replaced; an invalid entry is replaced on its own.
  const next: StoredSeeds = stored
    ? { ...stored, debugReport: { ...stored.debugReport, [issuerSchemaId]: seed } }
    : { version: 1, debugReport: { [issuerSchemaId]: seed } };
  store.setItem(TELEMETRY_SEEDS_KEY, JSON.stringify(next));
  return seed;
}

function parse(raw: string | null): StoredSeeds | undefined {
  if (raw === null) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.version !== 1 || !isRecord(value.debugReport)) return undefined;
    return value as StoredSeeds;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
