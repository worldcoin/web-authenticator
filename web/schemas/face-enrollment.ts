import { z } from "zod";

/**
 * Attested capture fields for the web Face API. Corresponds to the capture
 * data Oxide sends in `FaceEnrollmentMultipartPayload`.
 *
 * @see https://github.com/worldcoin/oxide/blob/996154744de0dc685c21968cc3d4d76d0b9afe3f/oxide/src/api/pop_face_backend_api/mod.rs#L141
 */
export interface EnrollmentCapture {
  readonly fields: readonly Readonly<{ name: string; value: string }>[];
  readonly attestation_header: string;
}

export const ENROLLMENT_FIELDS = [
  "contract_version", "sub", "capture_id", "timestamp",
  "face_embedding_shares_0", "face_embedding_shares_1", "face_embedding_shares_2",
  "face_embedding_version", "face_embedding_type", "face_embedding_inference_backend",
  "pcp_version", "associated_data_hash",
] as const;

export const EnrollmentCapture: z.ZodType<EnrollmentCapture> = z.object({
  fields: z.array(z.object({
    name: z.string(),
    value: z.string().min(1).refine(value => new TextEncoder().encode(value).length <= 8192),
  })).length(ENROLLMENT_FIELDS.length),
  attestation_header: z.string().refine(value => canonicalBase64(value, 1, 12_000)),
});

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) &&
    value !== "00000000-0000-0000-0000-000000000000";
}

export function isCanonicalSubject(value: unknown): value is string {
  return typeof value === "string" && /^0x[1-9a-f][0-9a-f]{0,63}$/.test(value);
}

export function canonicalBase64(value: string, minBytes: number, maxBytes: number): boolean {
  if (value.length > Math.ceil(maxBytes / 3) * 4 || value.length % 4 !== 0) return false;
  try {
    const bytes = atob(value);
    return bytes.length >= minBytes && bytes.length <= maxBytes && btoa(bytes) === value;
  } catch {
    return false;
  }
}
