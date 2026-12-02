import { expect, spyOn, test } from "bun:test";
import { startWalletRegionSelection } from "../lib/wallet-region";

test("the first healthy indexer chooses the region and cancels the other probes", async () => {
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockReturnValueOnce(new Promise<Response>(() => {}));
  try {
    const region = startWalletRegionSelection("staging", new AbortController().signal);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://indexer.us.id-infra.worldcoin.dev/health",
      "https://indexer.eu.id-infra.worldcoin.dev/health",
      "https://indexer.ap.id-infra.worldcoin.dev/health",
    ]);
    const signal = fetch.mock.calls[2][1]!.signal!;
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    expect(region()).toBe("eu");
  } finally {
    fetch.mockRestore();
  }
});

test("wallet activation immediately keeps the US default if no probe is ready", async () => {
  const late = Promise.withResolvers<Response>();
  const unavailable = new Response(null, { status: 503 });
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(unavailable)
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(unavailable);
  try {
    const region = startWalletRegionSelection("production", new AbortController().signal);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://indexer.us.id-infra.world.org/health",
      "https://indexer.eu.id-infra.world.org/health",
      "https://indexer.ap.id-infra.world.org/health",
    ]);
    expect(region()).toBe("us");
    expect(fetch.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
    late.resolve(new Response(null, { status: 200 }));
    await Bun.sleep(0);
    expect(region()).toBe("us");
  } finally {
    fetch.mockRestore();
  }
});
