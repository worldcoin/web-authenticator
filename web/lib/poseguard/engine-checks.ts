import { ENGINE_FRAMING_V1 } from "../rgbnet";
import type { PoseObservation } from "./types";

/**
 * The TEE worker's PoseGuard selfie pose, illumination and occlusion checks, in FaceEngine signs (positive pitch points up).
 * The TEE stays authoritative; the capture gate and the dev diagnostics check frames against these.
 */
export const ENGINE_POSE_V1 = Object.freeze({
  // HeadPoseValidator on the central frame: every bound is exclusive.
  central: { maxYaw: 18, minPitch: -20, maxPitch: 6, maxRoll: 45 },
  // The worker's own check of each challenge frame (`poseguard_challenge_tolerances`); see `axisMatches`. Roll stays
  // within `pose` of 0.
  challenge: { pose: 10, turnPitch: 30 },
});

/** A turn is a target at pitch 0 with a non-zero yaw. */
export function isTurn(target: EngineTarget): boolean {
  return target.pitch === 0 && target.yaw !== 0;
}

/**
 * The worker's check of one challenge axis, with `angle` and `target` in the same signs. An axis with a non-zero target
 * passes from `undershoot` short of the target onwards, however far past it; an axis targeted at 0 passes within `drift`.
 */
export function axisMatches(angle: number, target: number, undershoot: number, drift: number): boolean {
  return target === 0 ? Math.abs(angle) <= drift : Math.sign(target) * angle >= Math.abs(target) - undershoot;
}

/** How far an axis may drift from 0 when its target is 0: a turn's pitch gets `turnPitch`, everything else `pose`. */
export function driftLimit(target: EngineTarget, axis: "pitch" | "yaw"): number {
  const { pose, turnPitch } = ENGINE_POSE_V1.challenge;
  return axis === "pitch" && isTurn(target) ? turnPitch : pose;
}

export const ENGINE_ILLUMINATION_V1 = Object.freeze({ minMean: 40, maxMean: 200, maxVariance: 0.08 });

// OcclusionModelValidator on every PoseGuard frame. Sunglasses detection is off (exposure threshold 1.0), so a
// glasses failure is always reported as glasses, and hair never fails.
export const ENGINE_OCCLUSION_V1 = Object.freeze({ minUnoccluded: 0.05, maxGlasses: 0.6, maxMask: 0.6, maxOther: 0.35, maxHair: 1 });
// OcclusionModel's crop: the face box widened by this fraction of its size on every side, then clipped to the image.
const OCCLUSION_CROP_PADDING = 0.2;

/** OcclusionModel's five independent probabilities, in the model's output order. */
export type OcclusionScores = { unoccluded: number; glasses: number; mask: number; other: number; hair: number };
export type Occlusion = "glasses" | "mask" | "other" | "hair";

/** OcclusionModelValidator: a face clear enough passes outright; otherwise the first occlusion over its limit fails it. */
export function occlusionFailure(scores: OcclusionScores): Occlusion | undefined {
  const { minUnoccluded, maxGlasses, maxMask, maxOther, maxHair } = ENGINE_OCCLUSION_V1;
  if (scores.unoccluded > minUnoccluded) return;
  if (scores.glasses > maxGlasses) return "glasses";
  if (scores.mask > maxMask) return "mask";
  if (scores.other > maxOther) return "other";
  if (scores.hair > maxHair) return "hair";
}

/**
 * SubjectFace::crop_face for the occlusion model: pixel bounds [x0, y0, x1, y1). FaceEngine computes them in f32
 * and truncates, so the steps here round to f32 in the same order.
 */
export function occlusionCrop(box: Pick<PoseObservation, "left" | "top" | "right" | "bottom">, width: number, height: number) {
  const f = Math.fround;
  const padX = f(OCCLUSION_CROP_PADDING * f(f(f(box.right) - f(box.left)) * width));
  const padY = f(OCCLUSION_CROP_PADDING * f(f(f(box.bottom) - f(box.top)) * height));
  const edge = (value: number, size: number, pad: number) => Math.trunc(f(f(f(value) * size) + pad));
  return [
    Math.max(edge(box.left, width, -padX), 0), Math.max(edge(box.top, height, -padY), 0),
    Math.min(edge(box.right, width, padX), width), Math.min(edge(box.bottom, height, padY), height),
  ] as const;
}

export type EnginePose = { pitch: number; yaw: number; roll: number };
export type EngineTarget = { pitch: number; yaw: number };

/** The browser estimate in FaceEngine signs. The browser's pitch points down. */
export function enginePose(pose: PoseObservation): EnginePose {
  return { pitch: -pose.pitch, yaw: pose.yaw, roll: pose.roll };
}

/**
 * FaceEngine's roll: the angle from the physiological right eye (landmark 0) to the left eye (landmark 1).
 * Like FaceEngine, it uses landmarks as fractions of the image size, not pixels.
 */
export function eyeRoll(landmarks: readonly number[]): number {
  const [rightX, rightY, leftX, leftY] = landmarks;
  return Math.atan2(leftY - rightY, leftX - rightX) * 180 / Math.PI;
}

export type EngineCheck = {
  /** The FaceEngine validator, as named in the worker config. */
  check: string;
  /** The worker's ValidationReason when the check fails. */
  reason: string;
  value: number;
  limit: string;
  passed: boolean;
};

/**
 * Every check the browser can evaluate on one captured frame, against the TEE's own thresholds (no margin).
 * `pixels` is the RGBA frame; without it the illumination checks are left out.
 */
export function engineChecks(
  frame: { pose: PoseObservation; width: number; height: number; target: EngineTarget | null },
  pixels?: Uint8ClampedArray,
): EngineCheck[] {
  const { pose, width, height, target } = frame;
  const { minRelativeSize, maxRelativeSize, minResolutionPx, edgeMargin } = ENGINE_FRAMING_V1;
  const boxWidth = pose.right - pose.left, boxHeight = pose.bottom - pose.top;
  const angles = enginePose(pose);
  const checks: EngineCheck[] = [
    check("face_bbox_size_validator", "FaceTooSmall", Math.min(boxWidth, boxHeight), `> ${minRelativeSize}`, value => value > minRelativeSize),
    check("face_bbox_size_validator", "FaceTooBig", Math.max(boxWidth, boxHeight), `< ${maxRelativeSize}`, value => value < maxRelativeSize),
    check("face_bbox_resolution_validator", "FaceResolutionTooLow", Math.min(boxWidth * width, boxHeight * height), `> ${minResolutionPx} px`, value => value > minResolutionPx),
    alignmentCheck(pose, edgeMargin),
  ];
  if (target) {
    const { pose: tolerance } = ENGINE_POSE_V1.challenge;
    checks.push(
      challengeAxisCheck("yaw", angles.yaw, target),
      challengeAxisCheck("pitch", angles.pitch, target),
      check("poseguard roll", "PoseGuardTargetMismatch", Math.abs(angles.roll), `≤ ${tolerance}°`, value => value <= tolerance),
    );
  } else {
    const { maxYaw, minPitch, maxPitch, maxRoll } = ENGINE_POSE_V1.central;
    checks.push(
      check("head_pose_validator", "HeadPoseYaw", Math.abs(angles.yaw), `< ${maxYaw}°`, value => value < maxYaw),
      check("head_pose_validator", angles.pitch >= maxPitch ? "HeadPosePitchTooHigh" : "HeadPosePitchTooLow",
        angles.pitch, `${minPitch}° … ${maxPitch}° (up is positive)`, value => value > minPitch && value < maxPitch),
      check("head_pose_validator", "HeadPoseRoll", Math.abs(angles.roll), `< ${maxRoll}°`, value => value < maxRoll),
    );
  }
  if (pose.occlusion) checks.push(...occlusionChecks(pose.occlusion));
  if (pixels) {
    const { mean, variance } = faceIllumination(pixels, width, height, pose);
    const { minMean, maxMean, maxVariance } = ENGINE_ILLUMINATION_V1;
    checks.push(
      check("face_illumination_validator", mean <= minMean ? "ImageTooDark" : "ImageTooBright", mean, `${minMean} … ${maxMean}`, value => value > minMean && value < maxMean),
      check("face_illumination_validator", "IlluminationVariance", variance, `< ${maxVariance}`, value => value < maxVariance),
    );
  }
  return checks;
}

/** FaceIlluminationQa: grey mean (0–255) and histogram variance (0–1) of the face box, clipped to the image. */
export function faceIllumination(pixels: Uint8ClampedArray, width: number, height: number, box: Pick<PoseObservation, "left" | "top" | "right" | "bottom">) {
  const x0 = Math.max(0, Math.trunc(box.left * width)), y0 = Math.max(0, Math.trunc(box.top * height));
  const x1 = Math.min(width, Math.trunc(box.right * width)), y1 = Math.min(height, Math.trunc(box.bottom * height));
  const histogram = new Uint32Array(256);
  let sum = 0, count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const offset = (y * width + x) * 4;
      const grey = Math.min(255, 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2]);
      sum += grey;
      histogram[Math.round(grey)]++;
      count++;
    }
  }
  if (count === 0) return { mean: 0, variance: 0 };
  const mean = sum / count;
  let variance = 0;
  for (let level = 0; level < 256; level++) variance += histogram[level] / count * (level / 255 - mean / 255) ** 2;
  return { mean, variance };
}

/** FaceAlignmentValidator, named for the edge the face box comes closest to. */
function alignmentCheck(box: Pick<PoseObservation, "left" | "top" | "right" | "bottom">, edgeMargin: number): EngineCheck {
  const edges = [
    { reason: "FaceTooFarLeft", gap: box.left },
    { reason: "FaceTooHigh", gap: box.top },
    { reason: "FaceTooFarRight", gap: 1 - box.right },
    { reason: "FaceTooLow", gap: 1 - box.bottom },
  ];
  const closest = edges.reduce((nearest, edge) => edge.gap < nearest.gap ? edge : nearest);
  return check("face_alignment_validator", closest.reason, closest.gap, `≥ ${edgeMargin}`, value => value >= edgeMargin);
}

/** A targeted axis shows how far short of its target the frame stopped (negative past it); an axis at 0 shows its drift. */
function challengeAxisCheck(axis: "pitch" | "yaw", angle: number, target: EngineTarget): EngineCheck {
  const { pose: undershoot } = ENGINE_POSE_V1.challenge;
  const goal = target[axis];
  if (goal === 0) {
    const drift = driftLimit(target, axis);
    return check(`poseguard ${axis}`, "PoseGuardTargetMismatch", Math.abs(angle), `≤ ${drift}°`, () => axisMatches(angle, goal, undershoot, drift));
  }
  return check(`poseguard ${axis}`, "PoseGuardTargetMismatch", Math.abs(goal) - Math.sign(goal) * angle, `≤ ${undershoot}° short, no limit past`,
    () => axisMatches(angle, goal, undershoot, 0));
}

/** One row per OcclusionModelValidator limit. A row fails exactly when `occlusionFailure`, and so the capture gate, names it. */
function occlusionChecks(scores: OcclusionScores): EngineCheck[] {
  const { minUnoccluded, maxGlasses, maxMask, maxOther } = ENGINE_OCCLUSION_V1;
  const failure = occlusionFailure(scores);
  const limit = (max: number) => `≤ ${max}, or clear (${scores.unoccluded.toFixed(3)}) > ${minUnoccluded}`;
  return [
    check("occlusion_model_validator", "GlassesOcclusionDetected", scores.glasses, limit(maxGlasses), () => failure !== "glasses"),
    check("occlusion_model_validator", "MaskOcclusionDetected", scores.mask, limit(maxMask), () => failure !== "mask"),
    check("occlusion_model_validator", "OtherOcclusionDetected", scores.other, limit(maxOther), () => failure !== "other"),
  ];
}

function check(name: string, reason: string, value: number, limit: string, passes: (value: number) => boolean): EngineCheck {
  return { check: name, reason, value, limit, passed: passes(value) };
}
