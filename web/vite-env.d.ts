/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_POSTHOG_PROJECT_TOKEN?: string;
}

/** Build-time description of the gzipped WalletKit WASM (web/build/static-hosting.ts). */
declare const __WALLETKIT_WASM__: import("../config/build-manifest").WalletKitWasm;
