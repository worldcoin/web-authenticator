import { concatHex, keccak256, stringToHex } from 'viem'
import { ENVIRONMENTS, type ProtocolEnvironment } from '../../config/environment'
import { DeepFaceEnvelopeSchema, ProofContextRejectionSchema, ProofContextSchema, type DeepFaceProofRequest } from '../schemas/deep-face'
import { fetchUncredentialed } from './fetch-uncredentialed'
import { logProofContextFailure, type ProofContextFailure } from './flow-logging'
import { checkExpiry, parseRequestJson, validateSignature } from './proof-request'
import { InvalidResponseBodyError, readJson } from './response-body'

const MAX_PROOF_CONTEXT_BYTES = 16 * 1024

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
	const context = await fetchProofContext(appId, environment, signal)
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
	let status: number | undefined
	let failure: ProofContextFailure | undefined
	try {
		const response = await fetchUncredentialed(`${origin}/api/v4/proof-context/${appId}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ environment }),
		}, deadline)
		status = response.status
		if (status !== 200) {
			failure = await proofContextHttpFailure(response, deadline)
			throw new Error(`Developer Portal proof-context lookup failed (HTTP ${status}).`)
		}
		const context = ProofContextSchema.safeParse(await readJson(response, deadline, MAX_PROOF_CONTEXT_BYTES))
		if (!context.success) throw new InvalidResponseBodyError('Developer Portal returned an invalid proof context.')
		return context.data
	} catch (cause) {
		signal.throwIfAborted()
		if (deadline.aborted || (cause instanceof Error && cause.name === 'TimeoutError')) failure = 'TimeoutError'
		else if (cause instanceof InvalidResponseBodyError) failure = 'InvalidProofContext'
		logProofContextFailure(environment, failure ?? 'RequestFailed', status)
		throw cause
	}
}

async function proofContextHttpFailure(response: Response, signal: AbortSignal): Promise<ProofContextFailure> {
	const { status } = response
	if (status === 400) {
		// The Portal also uses 400 for registration failures. Only trust known codes, never the detail.
		const body = await readJson(response, signal, MAX_PROOF_CONTEXT_BYTES).catch(cause => {
			if (cause instanceof InvalidResponseBodyError) return undefined
			throw cause
		})
		const rejection = ProofContextRejectionSchema.safeParse(body)
		if (!rejection.success) return 'RequestRejected'
		switch (rejection.data.code) {
			case 'not_registered': return 'AppNotRegistered'
			case 'rp_not_active': return 'InactiveRP'
			default: return 'MalformedRequest'
		}
	}
	void response.body?.cancel().catch(() => {})
	if (status === 429) return 'RateLimited'
	if (status === 503) return 'PortalUnavailable'
	if (status >= 500) return 'PortalServerError'
	if (status >= 400) return 'RequestRejected'
	return 'UnexpectedStatus'
}
