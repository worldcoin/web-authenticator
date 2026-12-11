import { ProofResponse } from '../schemas/proof-response'

export function parseProofResponse(json: string): ProofResponse {
	const message = 'WalletKit returned an invalid proof response.'
	let value: unknown
	try {
		value = JSON.parse(json)
	} catch {
		throw new Error(message)
	}
	const parsed = ProofResponse.safeParse(value)
	if (!parsed.success || parsed.data.error) throw new Error(message)
	return parsed.data
}
