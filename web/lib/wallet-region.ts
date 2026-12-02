import { indexerOrigin, WALLET_REGIONS, type ProtocolEnvironment, type WalletRegion } from "../../config/environment";

const HEALTH_TIMEOUT_MS = 1_000;

/** Probe while the passkey and worker initialize. Reading the region never waits for a probe. */
export function startWalletRegionSelection(environment: ProtocolEnvironment, signal: AbortSignal): () => WalletRegion {
  const probes = new AbortController();
  const probeSignal = AbortSignal.any([signal, probes.signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]);
  let region: WalletRegion = "us";

  void Promise.any(WALLET_REGIONS.map(async candidate => {
    const response = await fetch(`${indexerOrigin(environment, candidate)}/health`, {
      signal: probeSignal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Indexer ${candidate} health check returned ${response.status}`);
    return candidate;
  })).then(
    selected => {
      if (!probeSignal.aborted) region = selected;
      probes.abort();
    },
    () => probes.abort(), // If none are healthy, keep the US default.
  );

  return () => {
    probes.abort();
    return region;
  };
}
