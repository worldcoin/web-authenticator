import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { CredentialMetadata } from '../lib/walletkit'
import { credentialAvailability, credentialRequirementsLabel } from '../lib/proof-request'
import type { Constraint, ProofRequest } from '../schemas/proof-request'

const request = (constraints?: Constraint): ProofRequest => ({
	id: 'test',
	version: 1,
	proof_type: 'uniqueness',
	rp_id: 'rp_1',
	oprf_key_id: '0x1',
	nonce: '0x00',
	signature: '0x00',
	created_at: 100,
	expires_at: 200,
	action: '0x00',
	session_id: null,
	proof_requests: [
		{ identifier: 'selfie', issuer_schema_id: 11 },
		{ identifier: 'orb', issuer_schema_id: 1 },
	],
	constraints,
})
const credential = (schema: number, overrides: Partial<CredentialMetadata> = {}): CredentialMetadata =>
	({
		credentialId: BigInt(schema),
		issuerSchemaId: BigInt(schema),
		genesisIssuedAt: BigInt(100),
		expiresAt: BigInt(300),
		isExpired: false,
		...overrides,
	}) as CredentialMetadata

test('a missing selfie credential starts enrollment; an available one continues to proof', () => {
	const selfie = request('selfie')
	assert.equal(credentialAvailability(selfie, []).needsPresenceEnrollment, true)
	const available = credentialAvailability(selfie, [credential(11)])
	assert.equal(available.satisfied, true)
	assert.equal(available.needsPresenceEnrollment, false)
})

test('an expired selfie credential can enroll but an active credential outside date bounds does not loop', () => {
	const selfie = request('selfie')
	assert.equal(credentialAvailability(selfie, [credential(11, { isExpired: true })]).needsPresenceEnrollment, true)
	selfie.proof_requests[0].genesis_issued_at_min = 150
	const unavailable = credentialAvailability(selfie, [credential(11)])
	assert.equal(unavailable.satisfied, false)
	assert.equal(unavailable.needsPresenceEnrollment, false)
})

test('an available alternative skips selfie enrollment, including nested constraints', () => {
	const alternative = request({ any: [{ all: ['selfie'] }, 'orb'] })
	for (const schema of [1, 11]) {
		const available = credentialAvailability(alternative, [credential(schema)])
		assert.equal(available.satisfied, true)
		assert.equal(available.canEnrollPresence, false)
		assert.equal(available.needsPresenceEnrollment, false)
	}
	const missing = credentialAvailability(alternative, [])
	assert.equal(missing.satisfied, false)
	assert.equal(missing.canEnrollPresence, true)
	assert.equal(missing.needsPresenceEnrollment, false)
	assert.equal(missing.requiresOrb, false)
})

test('enrollment is offered only when adding selfie can satisfy the complete request', () => {
	for (const all of [request(), request({ all: ['selfie', 'orb'] })]) {
		assert.equal(credentialAvailability(all, []).needsPresenceEnrollment, false)
		assert.equal(credentialAvailability(all, [credential(1)]).needsPresenceEnrollment, true)
	}
	assert.equal(credentialAvailability(request('orb'), []).needsPresenceEnrollment, false)
})

test('Orb-only requests use an eligible Orb credential and never substitute Selfie', () => {
	const orb = request('orb')
	for (const records of [[], [credential(11)], [credential(1, { isExpired: true })]]) {
		const result = credentialAvailability(orb, records)
		assert.equal(result.satisfied, false)
		assert.equal(result.requiresOrb, true)
		assert.equal(result.canEnrollPresence, false)
		assert.equal(result.needsPresenceEnrollment, false)
	}
	assert.equal(credentialAvailability(orb, [credential(1)]).satisfied, true)
	orb.proof_requests[1].expires_at_min = 400
	assert.equal(credentialAvailability(orb, [credential(1)]).satisfied, false)
})

test('unknown issuers and nested alternatives do not become an automatic Selfie choice', () => {
	const mixed = request({ any: ['selfie', { all: ['orb', 'other'] }] })
	mixed.proof_requests.push({ identifier: 'other', issuer_schema_id: 128 })
	const result = credentialAvailability(mixed, [])
	assert.equal(result.canEnrollPresence, true)
	assert.equal(result.needsPresenceEnrollment, false)
	mixed.constraints = 'other'
	assert.equal(credentialAvailability(mixed, []).canEnrollPresence, false)
	assert.equal(credentialAvailability(mixed, [credential(128)]).satisfied, true)
})

test('Selfie required in every alternative only enrolls when it can complete the request', () => {
	const mixed = request({ any: [{ all: ['selfie', 'orb'] }, { all: ['selfie', 'other'] }] })
	mixed.proof_requests.push({ identifier: 'other', issuer_schema_id: 128 })
	assert.equal(credentialAvailability(mixed, []).canEnrollPresence, false)
	assert.equal(credentialAvailability(mixed, [credential(128)]).needsPresenceEnrollment, true)
})

test('request summary preserves AND/OR groups and identifies credentials by schema', () => {
	assert.equal(credentialRequirementsLabel(request('orb')), 'Orb')
	assert.equal(credentialRequirementsLabel(request('selfie')), 'Proof of Presence')
	assert.equal(credentialRequirementsLabel(request()), '(Proof of Presence and Orb)')
	assert.equal(credentialRequirementsLabel(request({ any: ['selfie', 'orb'] })), '(Proof of Presence or Orb)')
	const nested = request({ any: ['selfie', { all: ['orb', 'other'] }] })
	nested.proof_requests.push({ identifier: 'other', issuer_schema_id: 128 })
	assert.equal(credentialRequirementsLabel(nested), '(Proof of Presence or (Orb and Schema 128))')
	nested.proof_requests[0].issuer_schema_id = 1
	assert.equal(credentialRequirementsLabel({ ...nested, constraints: 'selfie' }), 'Orb')
})
