import type { PngWorkerRequest, PngWorkerResponse, PoseObservation, PoseWorkerRequest, PoseWorkerResponse } from "./types";

const MAX_PNG_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export interface PoseDetector {
  /** Takes ownership of the bitmap, including on rejection. */
  analyze(frame: ImageBitmap, timestamp: number): Promise<PoseObservation | null>;
}

export interface PngEncoder {
  /** Takes ownership of the bitmap, including on rejection. A PNG that arrives after `signal` aborts is zeroed. */
  encode(frame: ImageBitmap, signal: AbortSignal): Promise<Uint8Array>;
}

export function openPoseDetector(signal: AbortSignal): Promise<PoseDetector> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./pose.worker.ts", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    let ready = false;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let pending: { resolve: (pose: PoseObservation | null) => void; reject: (cause: unknown) => void } | undefined;

    const stop = (error: unknown) => {
      if (stopped) return;
      stopped = true;
      worker.terminate();
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
      reject(error);
      pending?.reject(error);
      pending = undefined;
    };
    const abort = () => stop(signal.reason);
    const fail = () => stop(new Error("The head-pose detector stopped. Try again."));
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }: MessageEvent<PoseWorkerResponse>) => {
      clearTimeout(timer);
      if (data.type === "error") return stop(new Error(data.message));
      if (data.type === "ready" && !ready) {
        ready = true;
        resolve({
          analyze(frame, timestamp) {
            if (stopped || pending) {
              frame.close();
              return Promise.reject(signal.reason ?? new Error("The head-pose detector is unavailable."));
            }
            return new Promise((resolveFrame, rejectFrame) => {
              pending = { resolve: resolveFrame, reject: rejectFrame };
              timer = setTimeout(fail, 8_000);
              try { worker.postMessage({ type: "analyze", frame, timestamp } satisfies PoseWorkerRequest, [frame]); }
              catch { frame.close(); fail(); }
            });
          },
        });
        return;
      }
      if (data.type !== "result" || !pending) return fail();
      const current = pending;
      pending = undefined;
      current.resolve(data.pose);
    };
    signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(fail, 40_000);
    try { worker.postMessage({ type: "init" } satisfies PoseWorkerRequest); }
    catch { fail(); }
  });
}

export function openPngEncoder(signal: AbortSignal): Promise<PngEncoder> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./png.worker.ts", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    let ready = false;
    let stopped = false;
    let nextId = 0;
    const startup = setTimeout(() => fail(), 40_000);
    // Keyed by ID: encodes overlap, and the worker may answer them out of order.
    const pending = new Map<number, { resolve: (png: Uint8Array) => void; reject: (cause: unknown) => void }>();

    const stop = (error: unknown) => {
      if (stopped) return;
      stopped = true;
      worker.terminate();
      signal.removeEventListener("abort", abort);
      clearTimeout(startup);
      reject(error);
      for (const encode of [...pending.values()]) encode.reject(error);
    };
    const abort = () => stop(signal.reason);
    const fail = (message = "The PNG encoder stopped. Try again.") => stop(new Error(message));
    const receive = (id: number, png: Uint8Array) => {
      const encode = pending.get(id);
      // Nobody waits for this PNG any more: its encode was aborted, or the encoder stopped.
      if (!encode) {
        png.fill(0);
        return;
      }
      if (png.byteLength > MAX_PNG_BYTES) {
        png.fill(0);
        return fail("Camera PNG is outside the supported size.");
      }
      if (!PNG_SIGNATURE.every((byte, index) => png[index] === byte)) {
        png.fill(0);
        return fail("Could not capture a PNG frame.");
      }
      encode.resolve(png);
    };
    const encode = (frame: ImageBitmap, encodeSignal: AbortSignal) => {
      if (stopped || encodeSignal.aborted) {
        frame.close();
        return Promise.reject(encodeSignal.aborted ? encodeSignal.reason : signal.reason ?? new Error("The PNG encoder is unavailable."));
      }
      const id = nextId++;
      return new Promise<Uint8Array>((resolveEncode, rejectEncode) => {
        const settle = () => {
          pending.delete(id);
          clearTimeout(timer);
          encodeSignal.removeEventListener("abort", abortEncode);
        };
        const abortEncode = () => { settle(); rejectEncode(encodeSignal.reason); };
        const timer = setTimeout(() => fail(), 8_000);
        pending.set(id, {
          resolve: png => { settle(); resolveEncode(png); },
          reject: cause => { settle(); rejectEncode(cause); },
        });
        encodeSignal.addEventListener("abort", abortEncode, { once: true });
        try { worker.postMessage({ type: "encode", id, frame } satisfies PngWorkerRequest, [frame]); }
        catch { frame.close(); fail(); }
      });
    };
    worker.onerror = () => fail();
    worker.onmessageerror = () => fail();
    worker.onmessage = ({ data }: MessageEvent<PngWorkerResponse>) => {
      if (data.type === "png") return receive(data.id, new Uint8Array(data.png));
      if (stopped) return;
      if (data.type === "error") return stop(new Error(data.message));
      if (data.type !== "ready" || ready) return fail();
      ready = true;
      clearTimeout(startup);
      resolve({ encode });
    };
    signal.addEventListener("abort", abort, { once: true });
    try { worker.postMessage({ type: "init" } satisfies PngWorkerRequest); }
    catch { fail(); }
  });
}
