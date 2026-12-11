import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { PngWorkerRequest, PngWorkerResponse } from "../lib/poseguard/types";
import { openPngEncoder } from "../lib/poseguard/worker";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

class FakeWorker {
  static created: FakeWorker[] = [];
  onmessage: ((event: { data: PngWorkerResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  readonly requests: { request: PngWorkerRequest; transfer?: Transferable[] }[] = [];
  terminated = false;

  constructor(readonly url: URL) {
    FakeWorker.created.push(this);
  }

  postMessage(request: PngWorkerRequest, transfer?: Transferable[]) {
    this.requests.push({ request, transfer });
  }

  terminate() {
    this.terminated = true;
  }

  reply(response: PngWorkerResponse) {
    this.onmessage?.({ data: response });
  }
}

const RealWorker = globalThis.Worker;
beforeEach(() => {
  FakeWorker.created = [];
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
});
afterEach(() => {
  globalThis.Worker = RealWorker;
  jest.useRealTimers();
});

function bitmap() {
  const frame = { closed: false, close() { frame.closed = true; } };
  return frame;
}

function png(...body: number[]): ArrayBuffer {
  return Uint8Array.of(...PNG_SIGNATURE, ...body).buffer;
}

function isZeroed(buffer: ArrayBuffer) {
  return new Uint8Array(buffer).every(byte => byte === 0);
}

async function openEncoder(signal = new AbortController().signal) {
  const opening = openPngEncoder(signal);
  const worker = FakeWorker.created.at(-1)!;
  worker.reply({ type: "ready" });
  return { encoder: await opening, worker };
}

function settledState(promise: Promise<unknown>) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

test("starts the PNG worker with a handshake, and fails when the browser cannot encode", async () => {
  const { worker } = await openEncoder();
  expect(worker.url.pathname).toEndWith("/png.worker.ts");
  expect(worker.requests.map(({ request }) => request)).toEqual([{ type: "init" }]);

  const opening = openPngEncoder(new AbortController().signal);
  const unsupported = FakeWorker.created.at(-1)!;
  unsupported.reply({ type: "error", message: "This browser cannot capture camera frames." });
  await expect(opening).rejects.toThrow("This browser cannot capture camera frames.");
  expect(unsupported.terminated).toBe(true);
});

test("transfers each frame and matches replies to encodes by ID, whatever their order", async () => {
  const { encoder, worker } = await openEncoder();
  const first = bitmap(), second = bitmap();
  const encodes = [
    encoder.encode(first as unknown as ImageBitmap, new AbortController().signal),
    encoder.encode(second as unknown as ImageBitmap, new AbortController().signal),
  ];
  expect(worker.requests.slice(1)).toEqual([
    { request: { type: "encode", id: 0, frame: first as unknown as ImageBitmap }, transfer: [first as unknown as ImageBitmap] },
    { request: { type: "encode", id: 1, frame: second as unknown as ImageBitmap }, transfer: [second as unknown as ImageBitmap] },
  ]);

  worker.reply({ type: "png", id: 1, png: png(2) });
  worker.reply({ type: "png", id: 0, png: png(1) });
  const [one, two] = await Promise.all(encodes);
  expect(one.at(-1)).toBe(1);
  expect(two.at(-1)).toBe(2);
  expect(worker.terminated).toBe(false);
});

test("fails every pending encode when the worker crashes, and refuses new ones", async () => {
  const { encoder, worker } = await openEncoder();
  const encodes = [bitmap(), bitmap()].map(frame => encoder.encode(frame as unknown as ImageBitmap, new AbortController().signal));
  worker.onerror?.();
  for (const encode of encodes) await expect(encode).rejects.toThrow("The PNG encoder stopped. Try again.");
  expect(worker.terminated).toBe(true);

  const late = bitmap();
  await expect(encoder.encode(late as unknown as ImageBitmap, new AbortController().signal)).rejects.toThrow("The PNG encoder is unavailable.");
  expect(late.closed).toBe(true);
});

test("stops when an encode gets no reply within 8 s", async () => {
  jest.useFakeTimers();
  const { encoder, worker } = await openEncoder();
  const encode = encoder.encode(bitmap() as unknown as ImageBitmap, new AbortController().signal);
  const state = settledState(encode);
  jest.advanceTimersByTime(7_999);
  await Promise.resolve();
  expect(state.settled).toBe(false);
  jest.advanceTimersByTime(1);
  await expect(encode).rejects.toThrow("The PNG encoder stopped. Try again.");
  expect(worker.terminated).toBe(true);
});

test("zeroes a PNG that arrives after its encode was aborted, and keeps encoding", async () => {
  const { encoder, worker } = await openEncoder();
  const controller = new AbortController();
  const reason = new Error("Capture ended");
  const abandoned = encoder.encode(bitmap() as unknown as ImageBitmap, controller.signal);
  controller.abort(reason);
  await expect(abandoned).rejects.toBe(reason);
  const late = png(1, 2, 3);
  worker.reply({ type: "png", id: 0, png: late });
  expect(isZeroed(late)).toBe(true);

  const next = encoder.encode(bitmap() as unknown as ImageBitmap, new AbortController().signal);
  worker.reply({ type: "png", id: 1, png: png(4) });
  expect((await next).at(-1)).toBe(4);
});

test("stops with the encoder's signal and zeroes PNGs that arrive afterwards", async () => {
  const controller = new AbortController();
  const reason = new Error("Camera closed");
  const { encoder, worker } = await openEncoder(controller.signal);
  const encode = encoder.encode(bitmap() as unknown as ImageBitmap, new AbortController().signal);
  controller.abort(reason);
  await expect(encode).rejects.toBe(reason);
  expect(worker.terminated).toBe(true);
  const late = png(1);
  worker.reply({ type: "png", id: 0, png: late });
  expect(isZeroed(late)).toBe(true);
});

test.each([
  { label: "is not a PNG", reply: () => Uint8Array.of(1, 2, 3).buffer, message: "Could not capture a PNG frame." },
  { label: "is over 8 MiB", reply: () => { const bytes = new Uint8Array(8 * 1024 * 1024 + 1); bytes.set(PNG_SIGNATURE); return bytes.buffer; }, message: "Camera PNG is outside the supported size." },
])("rejects and zeroes a reply that $label", async ({ reply, message }) => {
  const { encoder, worker } = await openEncoder();
  const encode = encoder.encode(bitmap() as unknown as ImageBitmap, new AbortController().signal);
  const bytes = reply();
  new Uint8Array(bytes).fill(7, PNG_SIGNATURE.length);
  worker.reply({ type: "png", id: 0, png: bytes });
  await expect(encode).rejects.toThrow(message);
  expect(isZeroed(bytes)).toBe(true);
  expect(worker.terminated).toBe(true);
});
