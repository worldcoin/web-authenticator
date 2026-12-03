import { z } from "zod";

export const MAX_DEBUG_MILESTONES = 12;

const DiagnosticStageSchema = z.enum([
  "passkey", "capture", "wallet_ready", "credential_prepare", "camera", "poseguard",
  "enrollment_submit", "enrollment_poll", "credential_store",
  "proof_generate", "proof_validate", "proof_share",
]);

const DiagnosticOutcomeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("failed"), reason: z.enum([
    "operation_failed", "timeout", "passkey_not_allowed", "permission_denied", "device_unavailable", "aborted", "enrollment_failed",
  ]) }),
  z.strictObject({ type: z.literal("rejected"), reason: z.enum([
    "quality_rejected", "challenge_rejected", "poseguard_rejected", "not_unique", "nullifier_replay",
  ]), step: z.int().min(1).max(4).optional() }),
  z.strictObject({ type: z.literal("pending"), reason: z.enum(["enrollment_pending", "credential_store_pending"]) }),
  z.strictObject({ type: z.literal("cancelled"), reason: z.literal("user_cancelled") }),
  z.strictObject({ type: z.literal("expired"), reason: z.literal("request_expired") }),
  z.strictObject({ type: z.literal("interrupted"), reason: z.enum(["tab_backgrounded", "page_left"]) }),
]);

const DiagnosticMilestoneSchema = z.strictObject({ stage: DiagnosticStageSchema, elapsedMs: z.int().nonnegative() });

/** A browser's compressed secp256k1 debug report key: 33 bytes as 66 lowercase hex characters. */
export const DebugReportIdSchema = z.string().regex(/^0[23][0-9a-f]{64}$/);

export const SelfieCheckDebugReportSchema = z.strictObject({
  // The upload key embeds the session ID, and the backend accepts only the canonical lowercase form.
  sessionId: z.uuidv4().regex(/^[0-9a-f-]+$/),
  // Unix seconds when the report was filed; values in milliseconds are rejected.
  ts: z.int().nonnegative().max(9_999_999_999),
  metadata: z.strictObject({
    schemaVersion: z.literal(1),
    os: z.literal("web"),
    debugReportId: DebugReportIdSchema,
    flowId: z.uuidv4(),
    environment: z.enum(["staging", "sandbox", "production"]),
    elapsedMs: z.int().nonnegative(),
    stage: DiagnosticStageSchema,
    outcome: DiagnosticOutcomeSchema,
    milestones: z.array(DiagnosticMilestoneSchema).min(1).max(MAX_DEBUG_MILESTONES),
  }),
});

export type DiagnosticStage = z.infer<typeof DiagnosticStageSchema>;
export type DiagnosticOutcome = z.infer<typeof DiagnosticOutcomeSchema>;
export type DiagnosticMilestone = z.infer<typeof DiagnosticMilestoneSchema>;
export type SelfieCheckDebugReport = z.infer<typeof SelfieCheckDebugReportSchema>;
