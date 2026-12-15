import { concatHex, keccak256, stringToHex } from 'viem'
import type { ProtocolEnvironment } from '../../config/environment'
import { DeepFaceEnvelopeSchema, type DeepFaceProofRequest } from '../schemas/deep-face'
import { parseRequestJson, validateSignature } from './proof-request'

export type DeepFaceRequest = {
	type: 'deepface'
	proof: DeepFaceProofRequest
}

export async function loadDeepFaceRequest(
	json: string,
	environment: ProtocolEnvironment,
	signal: AbortSignal
): Promise<DeepFaceRequest> {
	const parsed = DeepFaceEnvelopeSchema.safeParse(parseRequestJson(json))
	if (!parsed.success) throw new Error('Invalid or unsupported DeepFace request.')
	const { id, signal: legacySignal, proof } = parsed.data
	const challengeSignal = stringToHex(id)
	if (proof.id !== id || legacySignal !== id || proof.proof_requests.some(item => item.signal !== challengeSignal))
		throw new Error('DeepFace challenge ID and signals disagree.')

	// Zoom replaces the first byte of keccak256(nonce || UTF-8 challenge ID) with 0x03.
	const hash = keccak256(concatHex([proof.nonce, challengeSignal]))
	if (proof.action !== `0x03${hash.slice(4)}`)
		throw new Error('DeepFace challenge does not match the signed action.')
	await validateSignature(proof, signal, environment)
	return { type: 'deepface', proof }
}
