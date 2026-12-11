import { expect, test } from 'bun:test'
import { parseProofResponse } from '../lib/proof-response'
import { proofResponse } from './fixtures/proof-response'

test('proof response parsing preserves encoded material, claims and additive metadata', () => {
	for (const issuer of [11, '11']) {
		const source = proofResponse(issuer)
		const wire = {
			...source, metadata: { version: 'future' },
			responses: [{ ...source.responses[0], claims: ['0x01'], extra: { retained: true } }],
		}
		expect(parseProofResponse(JSON.stringify(wire))).toEqual(wire)
	}
})

test('proof response parsing accepts a null error but rejects even an empty error string', () => {
	const source = proofResponse()
	const success = { ...source, error: null }
	expect(parseProofResponse(JSON.stringify(success))).toEqual(success)
	expect(() => parseProofResponse(JSON.stringify({ ...source, error: '' }))).toThrow('WalletKit returned an invalid proof response.')
})

test('nullifiers must be canonical BN254 scalar field elements', () => {
	const modulus = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
	const source = proofResponse()
	const response = (nullifier: string) => JSON.stringify({
		...source, responses: [{ ...source.responses[0], nullifier }],
	})
	const largest = 'nil_' + (modulus - 1n).toString(16)
	expect(parseProofResponse(response(largest)).responses[0].nullifier).toBe(largest)
	for (const invalid of ['nil_' + modulus.toString(16), 'nil_' + 'f'.repeat(64), 'nil_' + 'g'.repeat(64)]) {
		expect(() => parseProofResponse(response(invalid))).toThrow('WalletKit returned an invalid proof response.')
	}
})

test('proof response parsing rejects malformed success bodies without exposing their contents', () => {
	const source = proofResponse()
	const invalidItems = [
		null, [], 'private proof', {},
		...['identifier', 'issuer_schema_id', 'proof', 'nullifier', 'expires_at_min'].map(key => ({ ...source.responses[0], [key]: undefined })),
		...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'not-an-integer', '18446744073709551616', '11\n'].map(issuer_schema_id => ({ ...source.responses[0], issuer_schema_id })),
		{ ...source.responses[0], proof: '00'.repeat(159) },
		{ ...source.responses[0], proof: source.responses[0].proof + '\n' },
		{ ...source.responses[0], nullifier: '0x' + '0'.repeat(64) },
		{ ...source.responses[0], nullifier: source.responses[0].nullifier + '\n' },
		{ ...source.responses[0], session_nullifier: 'unexpected session proof' },
		{ ...source.responses[0], claims: [1] },
	]
	for (const body of [
		null, [], {}, { ...source, id: 42 }, { ...source, version: 2 },
		{ ...source, error: 'private upstream error' }, { ...source, responses: [] },
		{ ...source, session_id: 'unexpected bound session' },
		{ ...source, responses: Array(33).fill(source.responses[0]) },
		...invalidItems.map(item => ({ ...source, responses: [item] })),
	]) {
		expect(() => parseProofResponse(JSON.stringify(body))).toThrow('WalletKit returned an invalid proof response.')
	}
	expect(() => parseProofResponse('{private invalid json')).toThrow('WalletKit returned an invalid proof response.')
})
