import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { WEB_ENROLLMENT_CONTEXT } from '../lib/oxide-web/zkp-authentication'
import { WalletKit } from '../lib/walletkit'
import type { WalletKit as PublishedWalletKit, CredentialStore } from '@worldcoin/walletkit-web'
import { proofResponse } from './fixtures/proof-response'

const SUBJECT_HEX = `0x${'1'.padStart(64, '0')}`
const FACTOR_HEX = `0x${'2'.padStart(64, '0')}`

function fixture(actualSubject = SUBJECT_HEX, computedSubject = SUBJECT_HEX) {
	const freed: string[] = []
	const parsedFields: string[] = []
	const field = (name: string, hex: string) => ({
		toHexString: async () => hex,
		free: () => freed.push(name),
	})
	let writes = 0
	let facePcpPublicKey: Uint8Array | undefined
	let failInit = false
	let failSub = false
	let proofJson = JSON.stringify({ ...proofResponse('11'), responses: [proofResponse('11').responses[0], proofResponse('128').responses[0]] })
	const credential = {
		sub: async () => field('actual', actualSubject),
		expiresAt: async () => BigInt(1000),
		issuerSchemaId: async () => BigInt(11),
		claimsHex: async () => ['score', 'matches', 'size'],
		free: () => freed.push('credential'),
	}
	const response = {
		toJson: async () => proofJson,
		free: () => freed.push('response'),
	}
	const authenticator = {
		initStorage: async () => {
			if (failInit) throw new Error('storage unavailable')
		},
		computeCredentialSub: async () => {
			if (failSub) throw new Error('subject unavailable')
			return field('expected', computedSubject)
		},
		generateCredentialBlindingFactorRemote: async () => field('factor', FACTOR_HEX),
		proveCredentialSub: async () => Uint8Array.of(0xa0),
		generateProof: async () => response,
		free: () => freed.push('authenticator'),
	}
	const client = {
		enrollSelfieWithPoseGuard: async (_config: string, _sub: string, key: Uint8Array) => { facePcpPublicKey = key },
		EmbeddedZkArtifacts: { new: async () => ({ free: () => freed.push('artifacts') }) },
		Authenticator: { initWithDefaults: async () => authenticator },
		Credential: { fromBytes: async () => credential },
		FieldElement: { tryFromHexString: async (hex: string) => {
			assert.match(hex, /^0x[0-9a-f]{64}$/)
			parsedFields.push(hex)
			return field('factor', hex)
		} },
		ProofRequest: { fromJson: async () => ({ free: () => freed.push('request') }) },
	} as unknown as PublishedWalletKit
	const store = {
		storeCredential: async (_credential: unknown, _factor: unknown, _expiry: bigint, associatedData: Uint8Array) => {
			assert.deepEqual(associatedData, Uint8Array.of(10, 11))
			writes++
			return BigInt(7)
		},
		fetchCredential: async () => credential,
	} as unknown as CredentialStore
	return {
		wallet: new WalletKit(client, store, 'staging', 'us'),
		freed,
		parsedFields,
		writes: () => writes,
		facePcpPublicKey: () => facePcpPublicKey,
		failInit: () => {
			failInit = true
		},
		failSub: () => {
			failSub = true
		},
		proofJson: (json: string) => { proofJson = json },
	}
}

test('published adapter refuses a different credential subject before writing and releases handles', async () => {
	const f = fixture('0x03')
	await f.wallet.initializeAuthenticator(new Uint8Array(32))
	await assert.rejects(f.wallet.storeCredential(new Uint8Array(), FACTOR_HEX, Uint8Array.of(10, 11), 11n), /subject does not match/)
	assert.equal(f.writes(), 0)
	for (const name of ['actual', 'expected', 'factor', 'credential']) assert.ok(f.freed.includes(name))
})

test('published adapter stores a matching credential and returns its schema/id', async () => {
	const f = fixture()
	await f.wallet.initializeAuthenticator(new Uint8Array(32))
	assert.deepEqual(await f.wallet.storeCredential(new Uint8Array(), FACTOR_HEX, Uint8Array.of(10, 11), 11n), {
		credentialId: BigInt(7),
		issuerSchemaId: BigInt(11),
	})
	assert.equal(f.writes(), 1)
})

test('failed vault initialization releases the authenticator and never marks the session ready', async () => {
	const f = fixture()
	f.failInit()
	await assert.rejects(f.wallet.initializeAuthenticator(new Uint8Array(32)), /storage unavailable/)
	assert.throws(() => f.wallet.listCredentials(), /Initialize the authenticator first/)
	assert.deepEqual(f.freed, ['authenticator', 'artifacts'])
})

test('uses the same subject in canonical form for enrollment and fixed width for the proof', async () => {
	const f = fixture()
	await f.wallet.initializeAuthenticator(new Uint8Array(32))
	const identity = await f.wallet.prepareCredential(11n)
	assert.deepEqual(identity, { blindingFactor: FACTOR_HEX, sub: '0x1' })
	const nonce = `0x${'3'.padStart(64, '0')}`
	await f.wallet.proveCredentialSub(nonce, WEB_ENROLLMENT_CONTEXT, identity.blindingFactor, identity.sub)
	assert.deepEqual(f.parsedFields, [nonce, WEB_ENROLLMENT_CONTEXT, FACTOR_HEX, SUBJECT_HEX])
})

test('subject preparation rejects zero and releases both fields', async () => {
	const f = fixture(SUBJECT_HEX, `0x${'0'.repeat(64)}`)
	await f.wallet.initializeAuthenticator(new Uint8Array(32))
	await assert.rejects(f.wallet.prepareCredential(11n), /invalid enrollment subject/)
	assert.deepEqual(f.freed.slice(-2), ['expected', 'factor'])
})

test('subject preparation releases the blinding factor when computation fails', async () => {
	const f = fixture()
	await f.wallet.initializeAuthenticator(new Uint8Array(32))
	f.failSub()
	await assert.rejects(f.wallet.prepareCredential(BigInt(11)), /subject unavailable/)
	assert.ok(f.freed.includes('factor'))
})

test('proof disclosure preserves only the selfie score and frees response/request/credential handles', async () => {
	const f = fixture()
	await f.wallet.initializeAuthenticator(new Uint8Array(32))
	const proof = JSON.parse(await f.wallet.generateProof('{}'))
	assert.deepEqual(proof.responses, [{ ...proofResponse('11').responses[0], claims: ['score'] }, proofResponse('128').responses[0]])
	for (const name of ['response', 'request', 'credential']) assert.ok(f.freed.includes(name))
})

test('malformed proof responses fail before credential access and release Rust handles', async () => {
	for (const json of ['{private malformed payload', JSON.stringify({ ...proofResponse(), responses: [null] }), JSON.stringify({ ...proofResponse(), error: 'private upstream error' })]) {
		const f = fixture()
		await f.wallet.initializeAuthenticator(new Uint8Array(32))
		f.proofJson(json)
		await assert.rejects(f.wallet.generateProof('{}'), { message: 'WalletKit returned an invalid proof response.' })
		assert.ok(f.freed.includes('response'))
		assert.ok(f.freed.includes('request'))
		assert.ok(!f.freed.includes('credential'))
	}
})

test('reopening the wallet reproduces its enrollment recipient after clearing the seed', async () => {
	async function recipient(byte: number) {
		const f = fixture()
		const seed = new Uint8Array(32).fill(byte)
		await f.wallet.initializeAuthenticator(seed)
		seed.fill(0)
		await f.wallet.enrollSelfieWithPoseGuard('{}', '0x1', async () => { throw new Error('unexpected capture') }, new AbortController().signal)
		return f.facePcpPublicKey()
	}
	// Independent HKDF-SHA256 and X25519 vector from Node crypto.
	const key = await recipient(0)
	assert.equal(Buffer.from(key!).toString('base64url'), 'RAb9AlUdfynguW5Bo92SJydNSra9cIiMHpPmMs5JbTs')
	assert.deepEqual(await recipient(0), key)
	assert.notDeepEqual(await recipient(1), key)
})
