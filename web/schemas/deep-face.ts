import { z } from 'zod'
import { AppIdSchema, SignedRequestSchema } from './proof-request'

const BN254_SCALAR_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n

const CredentialSchema = z.strictObject({
	signal: z.string(),
	genesis_issued_at_min: z.null().optional(),
	expires_at_min: z.null().optional(),
})
const OrbCredentialSchema = CredentialSchema.extend({ identifier: z.literal('poh'), issuer_schema_id: z.literal(1) })
const SelfieCredentialSchema = CredentialSchema.extend({ identifier: z.literal('selfie'), issuer_schema_id: z.literal(11) })

// Zoom's two-way WIP-202 request. The signature covers version, nonce, timestamps and action.
const DeepFaceProofRequestSchema = z.strictObject({
	...SignedRequestSchema.shape,
	version: z.literal(1),
	proof_type: z.literal('embedding_similarity'),
	rp_id: z.string().regex(/^rp_[0-9a-f]{16}$/),
	nonce: SignedRequestSchema.shape.nonce.refine(value => BigInt(value) < BN254_SCALAR_MODULUS),
	session_id: z.null().optional(),
	strictness: z.literal(1),
	return_live_capture: z.literal(true),
	proof_requests: z.union([
		z.tuple([SelfieCredentialSchema]),
		z.tuple([OrbCredentialSchema, SelfieCredentialSchema]),
	]),
})
export type DeepFaceProofRequest = z.infer<typeof DeepFaceProofRequestSchema>

// Only the registered IDs are needed from the Developer Portal's display metadata.
export const ProofContextSchema = z.object({
	app_id: AppIdSchema,
	rp_id: DeepFaceProofRequestSchema.shape.rp_id,
})

export const ProofContextRejectionSchema = z.object({
	code: z.enum(['invalid_request', 'invalid_json', 'validation_error', 'not_registered', 'rp_not_active']),
})

// Validate the unsigned legacy fields, keeping only the IDs needed for binding and the V4 proof.
const FaceImageSchema = z.strictObject({
	type: z.literal('face_image'),
	data: z.strictObject({
		image_url: z.url(),
		image_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
		encryption: z.strictObject({
			alg: z.literal('aes-256-gcm'),
			key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
			iv: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
		}),
	}),
})

const AccountLinkingSchema = z.strictObject({
	version: z.literal(1),
	token: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
	expires_at: z.iso.datetime(),
})

const RequestMetadataSchema = z.strictObject({
	created_at: z.iso.datetime(),
	expires_at: z.iso.datetime(),
	device_name: z.string().trim().min(1).max(64).optional(),
}).refine(metadata => Date.parse(metadata.expires_at) > Date.parse(metadata.created_at))

const LegacyConstraintsSchema = z.strictObject({
	any: z.array(z.strictObject({
		identifier: z.string().min(1),
		issuer_schema_id: z.union([z.literal(1), z.literal(11)]),
	})).min(1)
		.refine(items => new Set(items.map(item => item.identifier)).size === items.length)
		.refine(items => items.some(item => item.issuer_schema_id === 1)),
})

export const DeepFaceEnvelopeSchema = z.strictObject({
	type: z.literal('deep_face'),
	id: z.uuid(),
	challenges: z.tuple([FaceImageSchema]).optional(),
	account_linking: AccountLinkingSchema.optional(),
	request_metadata: RequestMetadataSchema.optional(),
	certificate_lifetime_seconds: z.int().positive().optional(),
	world_id_proof: z.strictObject({
		app_id: AppIdSchema,
		action: z.string().min(1),
		signal: z.string().min(1),
		verification_level: z.literal('orb'),
		constraints: LegacyConstraintsSchema.optional(),
	}),
	proof_request: DeepFaceProofRequestSchema,
}).transform(({ id, world_id_proof, proof_request }) => ({
	id,
	appId: world_id_proof.app_id,
	signal: world_id_proof.signal,
	proof: proof_request,
}))
