import type { ProtocolEnvironment } from '../../config/environment'
import type { openBridge } from './bridge'
import type { WalletKit } from './walletkit'
import { abortable } from './async'
import { returnUrl } from './connector'
import { parseProofResponse } from './proof-response'
import {
	credentialAvailability,
	parsePayload,
	validateSignature,
	checkExpiry,
} from './proof-request'
import type { ProofRequest } from '../schemas/proof-request'

export type WorldIdRequest = {
	type: 'wld'
	proof: ProofRequest
	label: string
	returnUrl?: string
	unsupportedReason?: string
	validate: (signal: AbortSignal) => Promise<void>
	deliver: (proof: string, signal: AbortSignal) => Promise<void>
	cancel: (signal: AbortSignal) => Promise<void>
}

/** The public flow currently supports only Selfie credentials, including every OR branch. */
export function publicRequestUnsupportedReason(request: WorldIdRequest): string | undefined {
	if (request.unsupportedReason) return request.unsupportedReason
	if (!request.proof.proof_requests.length || request.proof.proof_requests.some(item => item.issuer_schema_id !== 11))
		return 'This authenticator currently supports Proof of Presence requests only. Return to the requesting app to choose Proof of Presence.'
}

export async function loadWorldIdRequest(
	bridge: Awaited<ReturnType<typeof openBridge>>,
	connectorReturnUrl: string | undefined,
	environment: ProtocolEnvironment,
	signal: AbortSignal
): Promise<WorldIdRequest> {
	const payload = parsePayload(bridge.json, environment)
	await validateSignature(payload.proof_request, signal, environment)
	const callback = returnUrl(payload.return_to_url)
	// Connector metadata may confirm a payload callback, but cannot supply one.
	if (callback && connectorReturnUrl && callback !== connectorReturnUrl)
		throw new Error('Connector and encrypted request return URLs disagree.')
	return {
		type: 'wld',
		proof: payload.proof_request,
		label: payload.proof_request.rp_id,
		returnUrl: callback,
		unsupportedReason: payload.require_user_presence
			? 'This request requires World App user presence verification. The web authenticator does not implement that check.'
			: payload.identity_attributes?.length
				? 'Identity attribute attestation is not implemented by this web authenticator.'
				: undefined,
		validate: async signal => {
			await validateSignature(payload.proof_request, signal, environment)
		},
		deliver: async (proof, signal) => {
			const response = parseProofResponse(proof)
			if (response.id !== payload.proof_request.id)
				throw new Error('WalletKit returned an error or mismatched proof response.')
			checkExpiry(payload.proof_request)
			await bridge.send({ proof_response: response }, signal)
		},
		cancel: signal => bridge.send({ error_code: 'verification_rejected' }, signal),
	}
}
export async function checkRequestCredentials(incoming: WorldIdRequest, wallet: WalletKit, signal: AbortSignal) {
	const records = await abortable(wallet.listCredentials(), AbortSignal.any([signal, AbortSignal.timeout(10000)]))
	return credentialAvailability(incoming.proof, records)
}
