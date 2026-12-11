import { expect, test, type ConsoleMessage, type Page } from "@playwright/test";
import { installFixturePasskey, openPresenceRequest } from "../fixtures/request";

// The real WalletKit worker and WASM run here; only the passkey provider and account services are fixtures.
if (!("bun" in process.versions)) {
  test.beforeEach(async ({ page }) => {
    await installFixturePasskey(page);
    await page.route("https://**/*", route => route.fulfill({
      status: 503, body: "test dependency unavailable", headers: { "access-control-allow-origin": "*" },
    }));
  });

  test("WalletKit starts from the gzipped WASM under the deployed security headers", async ({ page, browserName }) => {
    test.setTimeout(120_000);
    const flow = recordWalletFlow(page);
    const documents = page.waitForResponse(response => new URL(response.url()).pathname === "/verify");
    await openPresenceRequest(page);
    expect((await documents).headers()["content-security-policy"]).toContain("connect-src 'self' blob: ");
    await flow.settled;

    expect(flow.steps).toContain("walletkit.wasm_load completed");
    // WalletKit keeps its vault in the origin private file system, which Playwright's WebKit does not
    // provide, so its worker cannot start there. "OperationError" is the logger's category for errors
    // other than a failed fetch (TypeError) or a WASM that does not compile or link.
    const privateFileSystem = await hasPrivateFileSystem(page);
    expect(privateFileSystem).toBe(browserName !== "webkit");
    expect(flow.failures).toEqual(privateFileSystem ? [] : ["walletkit.worker_initialize (OperationError)"]);
    if (privateFileSystem) expect(flow.steps).toContain("walletkit.storage_open completed");
  });

  test("a WalletKit WASM the host cannot serve stops the request with an explicit error", async ({ page }) => {
    // A static host answers a missing file with index.html.
    await page.route("**/assets/walletkit-*.wasm.gzip.bin", route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await openPresenceRequest(page);
    await expect(page.getByText("The authenticator could not load its wallet engine.")).toBeVisible();
  });

  for (const entry of ["/", "/verify"] as const) {
    test(`${entry} verifies WASM during passkey and waits to start the worker`, async ({ page }) => {
      const flow = recordWalletFlow(page);
      let downloads = 0;
      page.on("request", request => {
        if (new URL(request.url()).pathname.endsWith(".wasm.gzip.bin")) downloads++;
      });
      await openWithHeldPasskey(page, entry);
      await expect.poll(() => flow.steps).toContain("walletkit.wasm_load completed");
      expect(page.workers()).toHaveLength(0);
      expect(flow.steps).not.toContain("walletkit.worker_initialize started");
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("test-passkey", { detail: true })));
      await flow.settled;
      expect(downloads).toBe(1);
      const passkey = entry === "/" ? "passkey.unlock_prf" : "passkey.create";
      expect(flow.steps).toContain(`${passkey} completed`);
      expect(flow.steps.indexOf("walletkit.worker_initialize started")).toBeGreaterThan(flow.steps.indexOf(`${passkey} completed`));
      if (await hasPrivateFileSystem(page)) expect(flow.steps).toContain("walletkit.storage_open completed");
    });

    test(`${entry} cancels WASM loading when the passkey is dismissed`, async ({ page }) => {
      await page.addInitScript(() => {
        window.fetch = new Proxy(window.fetch, {
          apply(fetchOriginal, receiver, args: Parameters<typeof window.fetch>) {
            const [input, init] = args;
            if (!String(input).endsWith(".wasm.gzip.bin")) return Reflect.apply(fetchOriginal, receiver, args);
            return new Promise((_resolve, reject) => {
              document.documentElement.dataset.wasmPending = "true";
              const signal = init?.signal;
              signal?.addEventListener("abort", () => {
                document.documentElement.dataset.wasmCancelled = "true";
                reject(signal.reason);
              }, { once: true });
            });
          },
        });
      });
      const flow = recordWalletFlow(page);
      await openWithHeldPasskey(page, entry);
      await expect(page.locator("html")).toHaveAttribute("data-wasm-pending", "true");
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("test-passkey", { detail: false })));
      await expect(page.locator("html")).toHaveAttribute("data-wasm-cancelled", "true");
      expect(page.workers()).toHaveLength(0);
      expect(flow.steps).not.toContain("walletkit.worker_initialize started");
      await expect.poll(() => flow.failures).toContain("walletkit.wasm_load (AbortError)");
      expect(flow.failures.every(failure =>
        failure === "walletkit.wasm_load (AbortError)" ||
        /^passkey\.(unlock_prf|create) \(NotAllowedError\)$/.test(failure),
      )).toBe(true);
    });
  }
}

type FlowStep = { step?: string; status?: string; category?: string };

/** Records the app's logged wallet steps in order until the vault opens or a step fails. */
function recordWalletFlow(page: Page) {
  const steps: string[] = [];
  const failures: string[] = [];
  const settled = Promise.withResolvers<void>();
  let reading = Promise.resolve();
  page.on("pageerror", error => failures.push(`${error.name}: ${error.message}`));
  page.on("console", message => {
    reading = reading.then(async () => {
      const step = await flowStep(message);
      if (!step) return;
      steps.push(`${step.step} ${step.status}`);
      if (step.status === "failed") failures.push(`${step.step} (${step.category})`);
      if (step.status === "failed" || (step.step === "walletkit.storage_open" && step.status === "completed")) settled.resolve();
    });
  });
  return { steps, failures, settled: settled.promise };
}

/** Console text is engine-specific, so a step is read from the logged object. */
async function flowStep(message: ConsoleMessage): Promise<FlowStep | undefined> {
  if (!message.text().startsWith("authenticator_step")) return undefined;
  return await message.args()[1]?.jsonValue().catch(() => undefined) as FlowStep | undefined;
}

function hasPrivateFileSystem(page: Page): Promise<boolean> {
  return page.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false));
}

async function openWithHeldPasskey(page: Page, entry: "/" | "/verify") {
  const hold = () => page.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    const create = navigator.credentials.create.bind(navigator.credentials);
    const prompt = async () => {
      const accepted = await new Promise<boolean>(resolve => {
        window.addEventListener("test-passkey", event => resolve((event as CustomEvent<boolean>).detail), { once: true });
        document.documentElement.dataset.passkeyPending = "true";
      });
      if (!accepted) throw new DOMException("Passkey dismissed", "NotAllowedError");
    };
    navigator.credentials.get = async options => {
      await prompt();
      return get(options);
    };
    navigator.credentials.create = async options => {
      await prompt();
      return create(options);
    };
  });
  if (entry === "/verify") {
    await openPresenceRequest(page, "", "", hold);
  } else {
    await page.goto("/");
    await hold();
    await page.getByRole("button", { name: "Sign in with passkey" }).click();
  }
  await expect(page.locator("html")).toHaveAttribute("data-passkey-pending", "true");
}
