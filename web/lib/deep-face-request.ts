import { concatHex, keccak256, stringToHex } from 'viem'
import { ENVIRONMENTS, type ProtocolEnvironment } from '../../config/environment'
import { DeepFaceEnvelopeSchema, ProofContextSchema, type DeepFaceProofRequest } from '../schemas/deep-face'
import { fetchUncredentialed } from './fetch-uncredentialed'
import { logRpLookupFailure } from './flow-logging'
import { checkExpiry, parseRequestJson, validateSignature } from './proof-request'
import { readJson } from './response-body'

export type DeepFaceRequest = {
	type: 'deepface'
	appId: string
	proof: DeepFaceProofRequest
}

export async function loadDeepFaceRequest(
	json: string,
	environment: ProtocolEnvironment,
	signal: AbortSignal
): Promise<DeepFaceRequest> {
	const parsed = DeepFaceEnvelopeSchema.safeParse(parseRequestJson(json))
	if (!parsed.success) throw new Error('Invalid or unsupported DeepFace request.')
	const { id, appId, signal: legacySignal, proof } = parsed.data
	const challengeSignal = stringToHex(id)
	if (proof.id !== id || legacySignal !== id || proof.proof_requests.some(item => item.signal !== challengeSignal))
		throw new Error('DeepFace challenge ID and signals disagree.')

	// Zoom replaces the first byte of keccak256(nonce || UTF-8 challenge ID) with 0x03.
	const hash = keccak256(concatHex([proof.nonce, challengeSignal]))
	if (proof.action !== `0x03${hash.slice(4)}`)
		throw new Error('DeepFace challenge does not match the signed action.')
	await validateSignature(proof, signal, environment)

	// The envelope's app ID is outside the RP signature. Verify the pair independently.
	const context = await fetchProofContext(appId, environment, signal).catch(cause => {
		signal.throwIfAborted()
		logRpLookupFailure(cause, environment, 'developer_portal')
		throw cause
	})
	if (context.app_id !== appId || context.rp_id !== proof.rp_id)
		throw new Error('DeepFace app and registered RP do not match.')
	checkExpiry(proof)
	return { type: 'deepface', appId, proof }
}

async function fetchProofContext(appId: string, environment: ProtocolEnvironment, signal: AbortSignal) {
	const origin = ENVIRONMENTS[environment].proofContextOrigin
	if (!origin) throw new Error('DeepFace app verification is unavailable in this environment.')
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
	deadline.throwIfAborted()
	const response = await fetchUncredentialed(`${origin}/api/v4/proof-context/${appId}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ environment }),
	}, deadline)
	if (response.status !== 200) {
		void response.body?.cancel().catch(() => {})
		throw new Error(`Developer Portal proof-context lookup failed (HTTP ${response.status}).`)
	}
	const context = ProofContextSchema.safeParse(await readJson(response, deadline, 16 * 1024))
	if (!context.success) throw new Error('Developer Portal returned an invalid proof context.')
	return context.data
}
