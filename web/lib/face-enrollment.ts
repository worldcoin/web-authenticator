import {
  canonicalBase64,
  ENROLLMENT_FIELDS,
  type EnrollmentCapture,
  isCanonicalSubject,
  isCanonicalUuid,
} from "../schemas/face-enrollment";
import type { EnrollmentReceipt } from "../schemas/face-api";

const allowedFields = new Set<string>(ENROLLMENT_FIELDS);

/** Validate the invariants of a schema-parsed capture without normalizing attested fields. */
export function validateEnrollmentCapture(value: EnrollmentCapture): EnrollmentReceipt {
  const fields = new Map<string, string>();
  for (const field of value.fields) {
    if (!allowedFields.has(field.name) || fields.has(field.name)) {
      throw new TypeError("Invalid or duplicate TEE enrollment field");
    }
    fields.set(field.name, field.value);
  }
  const sub = fields.get("sub");
  const captureId = fields.get("capture_id");
  const timestamp = fields.get("timestamp")!;
  if (fields.get("contract_version") !== "2" || !isCanonicalSubject(sub) || !isCanonicalUuid(captureId) ||
    !/^[1-9][0-9]{0,18}$/.test(timestamp) || BigInt(timestamp) > 9_223_372_036_854_775_807n ||
    !/^0x[0-9a-f]{64}$/.test(fields.get("associated_data_hash")!)) {
    throw new TypeError("Invalid TEE enrollment identifiers or contract version");
  }
  for (const party of [0, 1, 2]) {
    if (!canonicalBase64(fields.get(`face_embedding_shares_${party}`)!, 48, 6144)) {
      throw new TypeError("Invalid encrypted enrollment share");
    }
  }
  return { sub, captureId };
}
