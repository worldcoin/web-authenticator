import type { PngWorkerRequest, PngWorkerResponse } from "./types";

self.onmessage = async ({ data }: MessageEvent<PngWorkerRequest>) => {
  try {
    if (data.type === "init") {
      if (typeof OffscreenCanvas !== "function" || typeof OffscreenCanvas.prototype.convertToBlob !== "function") {
        throw new Error("OffscreenCanvas cannot encode images.");
      }
      send({ type: "ready" });
      return;
    }
    try {
      const png = await encode(data.frame);
      send({ type: "png", id: data.id, png }, [png]);
    } finally {
      data.frame.close();
    }
  } catch {
    send({
      type: "error",
      message: data.type === "init" ? "This browser cannot capture camera frames." : "Could not capture a PNG frame.",
    });
  }
};

function send(response: PngWorkerResponse, transfer: Transferable[] = []) {
  self.postMessage(response, { transfer });
}

async function encode(frame: ImageBitmap): Promise<ArrayBuffer> {
  const canvas = new OffscreenCanvas(frame.width, frame.height);
  try {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is unavailable.");
    context.drawImage(frame, 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return await blob.arrayBuffer();
  } finally {
    canvas.width = canvas.height = 1;
  }
}
