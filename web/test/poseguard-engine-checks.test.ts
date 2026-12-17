import { expect, test } from "bun:test";
import { engineChecks, eyeRoll, faceIllumination, occlusionCrop, occlusionFailure } from "../lib/poseguard/engine-checks";
import type { PoseObservation } from "../lib/poseguard/types";

const centred: PoseObservation = { yaw: 0, pitch: 0, roll: 0, left: 0.2, right: 0.8, top: 0.2, bottom: 0.8 };

test("measures roll like FaceEngine: level eyes are 0° and a mirrored image is 180°", () => {
  // Landmark 0 is the physiological right eye, which appears on the image's left.
  expect(eyeRoll([0.4, 0.4, 0.6, 0.4])).toBe(0);
  expect(eyeRoll([0.4, 0.4, 0.6, 0.6])).toBeCloseTo(45);
  expect(Math.abs(eyeRoll([0.6, 0.4, 0.4, 0.4]))).toBe(180);
});

test.each([
  { label: "a clear face, whatever else scores high", scores: { unoccluded: 0.06, glasses: 0.99, mask: 0.99, other: 0.99 }, failure: undefined },
  { label: "glasses over 0.6", scores: { unoccluded: 0.05, glasses: 0.61 }, failure: "glasses" },
  { label: "glasses at 0.6", scores: { unoccluded: 0.05, glasses: 0.6 }, failure: undefined },
  { label: "a mask over 0.6", scores: { unoccluded: 0, mask: 0.61 }, failure: "mask" },
  { label: "another occlusion over 0.35", scores: { unoccluded: 0, other: 0.36 }, failure: "other" },
  { label: "glasses before a mask", scores: { unoccluded: 0, glasses: 0.9, mask: 0.9 }, failure: "glasses" },
  { label: "hair, which never fails", scores: { unoccluded: 0, hair: 1 }, failure: undefined },
] as const)("occlusion follows FaceEngine's OcclusionModelValidator: $label", ({ scores, failure }) => {
  expect(occlusionFailure({ glasses: 0, mask: 0, other: 0, hair: 0, ...scores })).toBe(failure);
});

test("crops the occlusion input like FaceEngine: 20 % padding on each side in f32, truncated, then clipped", () => {
  // In f32, 0.2 × 100 − 0.2 × 0.6 × 100 is 7.999999, which FaceEngine truncates to 7.
  expect(occlusionCrop(centred, 100, 100)).toEqual([7, 7, 92, 92]);
  // 0.05 × 101 − 0.2 × 0.5 × 101 = −5.05 truncates to −5, then clips to 0.
  expect(occlusionCrop({ left: 0.05, top: 0.3, right: 0.55, bottom: 0.7 }, 101, 50)).toEqual([0, 11, 65, 39]);
});

test("computes the face box's grey mean and histogram variance", () => {
  // 2×1 image; the box covers only the left pixel, then both.
  const pixels = new Uint8ClampedArray([100, 100, 100, 255, 200, 200, 200, 255]);
  expect(faceIllumination(pixels, 2, 1, { left: 0, top: 0, right: 0.5, bottom: 1 })).toEqual({ mean: 100, variance: 0 });
  const both = faceIllumination(pixels, 2, 1, { left: 0, top: 0, right: 1, bottom: 1 });
  expect(both.mean).toBeCloseTo(150);
  expect(both.variance).toBeCloseTo((50 / 255) ** 2);
});

test("names the TEE reason for each central check a frame fails", () => {
  // Browser pitch -8 is a chin raised 8°.
  const failing = (pose: Partial<PoseObservation>) => engineChecks({ pose: { ...centred, ...pose }, width: 758, height: 1080, target: null })
    .filter(check => !check.passed).map(check => check.reason);
  expect(failing({})).toEqual([]);
  expect(failing({ pitch: -8 })).toEqual(["HeadPosePitchTooHigh"]);
  expect(failing({ pitch: 21 })).toEqual(["HeadPosePitchTooLow"]);
  expect(failing({ yaw: 18 })).toEqual(["HeadPoseYaw"]);
  expect(failing({ left: 0.05, right: 0.9 })).toEqual(["FaceTooBig"]);
  expect(failing({ left: 0.25, right: 0.75 })).toEqual(["FaceTooSmall"]);
  expect(failing({ roll: 180 })).toEqual(["HeadPoseRoll"]);
});

test("shows the occlusion scores, failing only the occlusion the capture gate names", () => {
  const occlusionRows = (occlusion: PoseObservation["occlusion"], target: { pitch: number; yaw: number } | null = null) =>
    engineChecks({ pose: { ...centred, occlusion }, width: 758, height: 1080, target })
      .filter(check => check.check === "occlusion_model_validator");
  const covered = { unoccluded: 0.01, glasses: 0.9, mask: 0.9, other: 0, hair: 0 };
  expect(occlusionRows(covered).map(row => [row.reason, row.value, row.passed])).toEqual([
    ["GlassesOcclusionDetected", 0.9, false],
    ["MaskOcclusionDetected", 0.9, true],
    ["OtherOcclusionDetected", 0, true],
  ]);
  expect(occlusionRows(covered, { pitch: 0, yaw: 30 }).filter(row => !row.passed)).toHaveLength(1);
  expect(occlusionRows({ ...covered, unoccluded: 0.06 }).every(row => row.passed)).toBe(true);
  expect(occlusionRows(null)).toEqual([]);
});

test("checks a challenge frame against its target and the PoseGuard roll tolerance", () => {
  const checks = engineChecks({ pose: { ...centred, yaw: 31, roll: 11 }, width: 758, height: 1080, target: { pitch: 0, yaw: 30 } });
  expect(checks.filter(check => !check.passed).map(check => check.check)).toEqual(["poseguard roll"]);
});

test("checks challenge undershoot, overshoot and drift in FaceEngine signs", () => {
  const failing = (pose: Partial<PoseObservation>, target: { pitch: number; yaw: number }) =>
    engineChecks({ pose: { ...centred, ...pose }, width: 758, height: 1080, target })
      .filter(check => check.check.startsWith("poseguard") && !check.passed).map(check => check.check);
  // Browser pitch points down. Exercise both pitch directions with a simultaneous yaw target.
  for (const sign of [-1, 1]) {
    const target = { pitch: sign * 17, yaw: sign * 30 };
    expect(failing({ pitch: -sign * 7, yaw: sign * 20 }, target)).toEqual([]);
    expect(failing({ pitch: -sign * 57, yaw: sign * 70 }, target)).toEqual([]);
    expect(failing({ pitch: -sign * 58, yaw: sign * 71 }, target)).toEqual(["poseguard yaw", "poseguard pitch"]);
    expect(failing({ pitch: -sign * 6, yaw: sign * 19 }, target)).toEqual(["poseguard yaw", "poseguard pitch"]);
  }
  expect(failing({ yaw: 60, pitch: -30 }, { pitch: 0, yaw: 30 })).toEqual([]);
  expect(failing({ yaw: 19, pitch: 31 }, { pitch: 0, yaw: 30 })).toEqual(["poseguard yaw", "poseguard pitch"]);
  expect(failing({ yaw: -10, pitch: -40 }, { pitch: 17, yaw: 0 })).toEqual([]);
  expect(failing({ yaw: 11, pitch: -6 }, { pitch: 17, yaw: 0 })).toEqual(["poseguard yaw", "poseguard pitch"]);
  expect(failing({ yaw: 0, pitch: 17 }, { pitch: 17, yaw: 0 })).toEqual(["poseguard pitch"]);
});

test("names the image edge a face box is too close to", () => {
  const failing = (box: Partial<PoseObservation>) => engineChecks({ pose: { ...centred, ...box }, width: 758, height: 1080, target: null })
    .filter(check => check.check === "face_alignment_validator" && !check.passed).map(check => check.reason);
  expect(failing({})).toEqual([]);
  expect(failing({ left: 0.01, right: 0.61 })).toEqual(["FaceTooFarLeft"]);
  expect(failing({ top: 0.3, bottom: 0.995 })).toEqual(["FaceTooLow"]);
});
