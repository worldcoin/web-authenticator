import { z } from 'zod'
import { isCanonicalSubject, isCanonicalUuid } from './face-enrollment-contract'

const receiptIdentity = {
	sub: z.string().refine(isCanonicalSubject),
	captureId: z.string().refine(isCanonicalUuid),
}

// Retained locally from the submitted capture, not returned by PUT.
export const EnrollmentReceiptSchema = z.object(receiptIdentity)
export const SubmissionAcceptanceSchema = z.object({})

/**
 * The enrollment record in Oxide's `FaceEnrollmentStatusResponse`.
 *
 * @see https://github.com/worldcoin/oxide/blob/996154744de0dc685c21968cc3d4d76d0b9afe3f/oxide/src/api/pop_face_backend_api/mod.rs#L76
 */
const FaceEnrollmentStatusResponseSchema = z.object({
	status: z.enum([
		'ENROLLMENT_IN_PROGRESS',
		'ENROLLMENT_UNIQUE_SUCCESSFUL',
		'ENROLLMENT_NOT_UNIQUE',
		'ENROLLMENT_FAILED',
	]),
	capture_id: z.string(),
	credential: z.string().nullish(),
})

/**
 * The public Face identity status shared with Oxide's `FaceIdentityStatusResponse`.
 *
 * @see https://github.com/worldcoin/oxide/blob/996154744de0dc685c21968cc3d4d76d0b9afe3f/oxide/src/api/pop_face_backend_api/mod.rs#L102
 */
export const FaceIdentityStatusResponseSchema = z.object({
	status: z.enum(['NEW', 'VERIFIED', 'UNVERIFIED']),
	last_successful_capture_id: z.string().nullish(),
	enrollment_status: FaceEnrollmentStatusResponseSchema.nullish(),
	deletion_status: z.object({
		identity_status: z.string(),
		deletion_request_id: z.string().nullish(),
		idcomm_deletion_timestamp: z.string().nullish(),
		shares_deletion_timestamp: z.string().nullish(),
		shares_scheduled_deletion_timestamp: z.string().nullish(),
	}).nullish(),
})

export const SignupServiceErrorSchema = z.object({
	error: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,127}$/),
	retryable: z.boolean().optional(),
})

export type FaceIdentityStatusResponse = z.infer<typeof FaceIdentityStatusResponseSchema>
