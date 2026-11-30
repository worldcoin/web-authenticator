import { abortable } from "../async";
import { logGlassesCheckUnavailable, type GlassesCheckFailure } from "../flow-logging";
import type { GlassesWorkerRequest, GlassesWorkerResponse, PoseObservation } from "./types";

const MODEL_STARTUP_MS = 20_000;
const FRAME_CHECK_MS = 600;
const GLASSES_HINT_THRESHOLD = 0.8;

/** Starts the optional classifier alongside camera setup. */
export function openGlassesDetector(lifetime: AbortSignal) {
  lifetime.throwIfAborted();
  let worker: Worker;
  try {
    worker = new Worker(new URL("./glasses.worker.ts", import.meta.url), { type: "module" });
  } catch {
    logGlassesCheckUnavailable("worker_failed");
    return;
  }

  let ready = false;
  let stopped = false;
  let pending: ((probability: number | undefined) => void) | undefined;
  const startup = setTimeout(() => stop("startup_timeout"), MODEL_STARTUP_MS);
  const abort = () => stop();
  function stop(reason?: GlassesCheckFailure) {
    if (stopped) return;
    stopped = true;
    ready = false;
    clearTimeout(startup);
    lifetime.removeEventListener("abort", abort);
    worker.terminate();
    pending?.(undefined);
    pending = undefined;
    if (reason) logGlassesCheckUnavailable(reason);
  }

  lifetime.addEventListener("abort", abort, { once: true });
  worker.onerror = worker.onmessageerror = () => stop("worker_failed");
  worker.onmessage = ({ data }: MessageEvent<GlassesWorkerResponse>) => {
    if (data.type === "ready" && !ready) {
      clearTimeout(startup);
      ready = true;
      return;
    }
    if (data.type === "result" && pending) {
      const resolve = pending;
      pending = undefined;
      resolve(data.probability);
      return;
    }
    stop(data.type === "error" ? data.reason : "worker_failed");
  };

  return async (frame: HTMLCanvasElement, face: PoseObservation, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!ready) return;
    const deadline = AbortSignal.timeout(FRAME_CHECK_MS);
    const active = AbortSignal.any([lifetime, signal, deadline]);
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await abortable(cropFace(frame, face).then(cropped => {
        if (active.aborted) { cropped?.close(); active.throwIfAborted(); }
        return cropped;
      }), active);
      if (!bitmap || !ready) return;

      const result = new Promise<number | undefined>(resolve => { pending = resolve; });
      worker.postMessage({ frame: bitmap } satisfies GlassesWorkerRequest, [bitmap]);
      bitmap = undefined;
      const probability = await abortable(result, active);
      return probability === undefined ? undefined : probability >= GLASSES_HINT_THRESHOLD;
    } catch {
      const cancelled = signal.aborted || lifetime.aborted;
      stop(cancelled ? undefined : deadline.aborted ? "inference_timeout" : "inference_failed");
      signal.throwIfAborted();
    } finally {
      bitmap?.close();
    }
  };
}

async function cropFace(frame: HTMLCanvasElement, face: PoseObservation) {
  const left = Math.max(0, Math.floor(face.left * frame.width));
  const top = Math.max(0, Math.floor(face.top * frame.height));
  const right = Math.min(frame.width, Math.ceil(face.right * frame.width));
  const bottom = Math.min(frame.height, Math.ceil(face.bottom * frame.height));
  if (right > left && bottom > top) return createImageBitmap(frame, left, top, right - left, bottom - top);
}
