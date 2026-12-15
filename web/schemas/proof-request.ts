import type { Hex } from 'viem'
import { z } from 'zod'

const hex = (value: unknown, size: number): value is Hex =>
	typeof value === 'string' && new RegExp(`^0x[0-9a-fA-F]{${size * 2}}$`).test(value)
const unsignedInteger = z.number().refine(value => Number.isSafeInteger(value) && value >= 0)
const fixedHex = (size: number) => z.custom<Hex>(value => hex(value, size))

export const Requirement = z.looseObject({
	identifier: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
	issuer_schema_id: unsignedInteger,
	signal: z.string().regex(/^0x(?:[0-9a-f]{2})*$/i).refine(value => value.length <= 4098).nullish(),
	genesis_issued_at_min: unsignedInteger.nullish(),
	expires_at_min: unsignedInteger.nullish(),
})
export type Requirement = z.infer<typeof Requirement>

export const ProofProtocol = z.looseObject({
	version: z.literal(1),
	proof_type: z.literal('uniqueness'),
	session_id: z.null().optional(),
})

export const SignedRequestSchema = z.object({
	id: z.string().refine(value => value.length > 0 && value.length <= 128),
	rp_id: z.string().regex(/^rp_[0-9a-f]{1,16}$/i),
	oprf_key_id: z.string().regex(/^0x[0-9a-f]{1,40}$/i),
	nonce: fixedHex(32),
	signature: fixedHex(65),
	created_at: unsignedInteger,
	expires_at: unsignedInteger,
	action: fixedHex(32),
})

export type SignedRequest = z.infer<typeof SignedRequestSchema>

const ProofMetadata = ProofProtocol.extend(SignedRequestSchema.shape)

export const AppIdSchema = z.string().regex(/^app_[0-9a-f]{32}$/i)

export const PayloadMetadata = z.looseObject({
	app_id: AppIdSchema,
	action: z.string().refine(value => value.length <= 1024),
	environment: z.enum(['staging', 'sandbox', 'production']),
	proof_request: ProofMetadata,
})

export const PayloadOptions = z.object({
	require_user_presence: z.boolean().optional(),
	identity_attributes: z.custom<unknown[]>(Array.isArray).nullish(),
	return_to_url: z.string().optional(),
})

export const Requirements = z.custom<unknown[]>(value => Array.isArray(value) && value.length >= 1 && value.length <= 32)

export type Constraint = string | { any: Constraint[] } | { all: Constraint[] }
export type ProofRequest = z.infer<typeof ProofMetadata> & {
	proof_requests: Requirement[]
	constraints?: Constraint | null
}
export type Payload = z.infer<typeof PayloadMetadata> & z.infer<typeof PayloadOptions> & {
	proof_request: ProofRequest
}
