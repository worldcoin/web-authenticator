import { z } from 'zod'
import { SignedRequest } from './proof-request'

const BN254_SCALAR_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n

const credential = z.strictObject({
	signal: z.string(),
	genesis_issued_at_min: z.null().optional(),
	expires_at_min: z.null().optional(),
})
const orb = credential.extend({ identifier: z.literal('poh'), issuer_schema_id: z.literal(1) })
const selfie = credential.extend({ identifier: z.literal('selfie'), issuer_schema_id: z.literal(11) })

// Zoom's two-way WIP-202 request. The signature covers version, nonce, timestamps and action.
const DeepFaceProof = z.strictObject({
	...SignedRequest.shape,
	version: z.literal(1),
	proof_type: z.literal('embedding_similarity'),
	rp_id: z.string().regex(/^rp_[0-9a-f]{16}$/),
	nonce: SignedRequest.shape.nonce.refine(value => BigInt(value) < BN254_SCALAR_MODULUS),
	session_id: z.null().optional(),
	strictness: z.literal(1),
	return_live_capture: z.literal(true),
	proof_requests: z.union([z.tuple([selfie]), z.tuple([orb, selfie])]),
})
export type DeepFaceProof = z.infer<typeof DeepFaceProof>

// Recognize Zoom's optional legacy fields, but strip the image data, linking
// token and display metadata. None of these are authenticated by the proof request.
export const DeepFaceEnvelope = z.strictObject({
	type: z.literal('deep_face'),
	id: z.uuid(),
	challenges: z.tuple([z.strictObject({ type: z.literal('face_image'), data: z.object({}) })]).optional(),
	account_linking: z.object({}).optional(),
	request_metadata: z.object({}).optional(),
	certificate_lifetime_seconds: z.int().positive().optional(),
	world_id_proof: z.object({
		app_id: z.string().min(1),
		action: z.string().min(1),
		signal: z.string(),
		verification_level: z.literal('orb'),
	}),
	proof_request: DeepFaceProof,
})
