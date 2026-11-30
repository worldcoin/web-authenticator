import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import wasmModuleUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";

export function configureOnnxWasm() {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = {
    wasm: new URL(wasmUrl, self.location.href).href,
    mjs: new URL(wasmModuleUrl, self.location.href).href,
  };
}

export async function loadModel(model: { url: string; bytes: number; sha256: string }) {
  const response = await fetch(model.url, { cache: "force-cache", credentials: "omit", signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error("The model could not be downloaded.");
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== model.bytes) throw new Error("Unexpected model size.");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") !== model.sha256) {
    throw new Error("Unexpected model checksum.");
  }
  return bytes;
}
