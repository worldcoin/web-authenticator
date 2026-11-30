import * as ort from "onnxruntime-web/wasm";
import { GLASSES_MODEL } from "../../../config/glasses-model";
import { configureOnnxWasm, loadModel } from "./worker-models";
import type { GlassesWorkerRequest, GlassesWorkerResponse } from "./types";

const INPUT_SIZE = 256;

void initialize();

async function initialize() {
  try {
    configureOnnxWasm();
    const classifier = await ort.InferenceSession.create(await loadModel(GLASSES_MODEL), { executionProviders: ["wasm"] });
    if (classifier.inputNames.length !== 1 || classifier.inputNames[0] !== "rgba" ||
        classifier.outputNames.length !== 1 || classifier.outputNames[0] !== "glasses_probability") {
      throw new Error("Unexpected glasses model interface.");
    }
    self.onmessage = async ({ data: { frame } }: MessageEvent<GlassesWorkerRequest>) => {
      try {
        send({ type: "result", probability: await classify(classifier, frame) });
      } catch {
        send({ type: "error", reason: "inference_failed" });
      } finally {
        frame.close();
      }
    };
    send({ type: "ready" });
  } catch {
    send({ type: "error", reason: "model_load_failed" });
  }
}

function send(response: GlassesWorkerResponse) {
  self.postMessage(response);
}

async function classify(classifier: ort.InferenceSession, frame: ImageBitmap) {
  const canvas = new OffscreenCanvas(INPUT_SIZE, INPUT_SIZE);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Canvas is unavailable.");
  context.imageSmoothingQuality = "high";
  context.drawImage(frame, 0, 0, INPUT_SIZE, INPUT_SIZE);
  const { data } = context.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE);
  const pixels = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let input: ort.Tensor | undefined;
  try {
    input = new ort.Tensor("uint8", pixels, [1, INPUT_SIZE, INPUT_SIZE, 4]);
    const outputs = await classifier.run({ rgba: input });
    try {
      const result = outputs.glasses_probability?.data;
      if (!(result instanceof Float32Array) || result.length !== 1 || !(result[0] >= 0 && result[0] <= 1)) {
        throw new Error("Unexpected glasses model output.");
      }
      return result[0];
    } finally {
      for (const output of Object.values(outputs)) output.dispose();
    }
  } finally {
    input?.dispose();
    pixels.fill(0);
    canvas.width = canvas.height = 1;
  }
}
