import 'fake-indexeddb/auto'
import sodium from 'libsodium-wrappers'
import { createStore, get, set } from 'idb-keyval'
import { SelfieCustody, validateSealedPackage } from '../lib/selfie-custody'
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { WEB_ENROLLMENT_CONTEXT } from '../lib/oxide-web/zkp-authentication'
import { WalletKit } from '../lib/walletkit'
import type { WalletKit as PublishedWalletKit, CredentialStore } from '@worldcoin/walletkit-web'
import { proofResponse } from './fixtures/proof-response'

const SUBJECT_HEX = `0x${'1'.padStart(64, '0')}`
const FACTOR_HEX = `0x${'2'.padStart(64, '0')}`

function fixture(actualSubject = SUBJECT_HEX, computedSubject = SUBJECT_HEX, custody?: SelfieCustody) {
	const freed: string[] = []
	const parsedFields: string[] = []
	const field = (name: string, hex: string) => ({
		toHexString: async () => hex,
		free: () => freed.push(name),
	})
	let writes = 0
	let failInit = false
	let failSub = false
	let proofJson = JSON.stringify({ ...proofResponse('11'), responses: [proofResponse('11').responses[0], proofResponse('128').responses[0]] })
	const credential = {
		sub: async () => field('actual', actualSubject),
		toBytes: async () => Uint8Array.of(42),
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
		terminate: () => {},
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
	const deleted: bigint[] = []
	const store = {
		listCredentials: async () => [{ credentialId: 6n, isExpired: true }, { credentialId: 7n, isExpired: false }],
		deleteCredential: async (id: bigint) => { deleted.push(id) },
		storeCredential: async () => {
			writes++
			return BigInt(7)
		},
		fetchCredential: async () => credential,
	} as unknown as CredentialStore
	return {
		wallet: new WalletKit(client, store, 'staging', 'us', undefined, custody),
		deleted,
		freed,
		parsedFields,
		writes: () => writes,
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
	await assert.rejects(f.wallet.storeCredential(new Uint8Array(), FACTOR_HEX), /subject does not match/)
	assert.equal(f.writes(), 0)
	for (const name of ['actual', 'expected', 'factor', 'credential']) assert.ok(f.freed.includes(name))
})

test('published adapter stores a matching credential and returns its schema/id', async () => {
	const f = fixture()
	await f.wallet.initializeAuthenticator(new Uint8Array(32))
	assert.deepEqual(await f.wallet.storeCredential(new Uint8Array(), FACTOR_HEX), {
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

test('reopens the TEE sealed box after unlock and removes it on credential deletion', async () => {
	const key = crypto.getRandomValues(new Uint8Array(32))
	const unlock = async () => {
		const { wallet } = fixture(SUBJECT_HEX, SUBJECT_HEX, await SelfieCustody.unlock(key, 'wallet'))
		await wallet.initializeAuthenticator(new Uint8Array(32))
		return wallet
	}
	const wallet = await unlock()
	assert.equal(await wallet.openSelfieCustody(), undefined)
	const recipient = await wallet.selfieCustodyRecipient()
	const archive = Uint8Array.of(1, 2, 3)
	assert.notDeepEqual((await wallet.selfieCustodyRecipient()).publicKey, recipient.publicKey)
	const sealed = sodium.crypto_box_seal(archive, recipient.publicKey).slice()
	await wallet.storeCredential(Uint8Array.of(42), FACTOR_HEX, undefined, 11n, { salt: recipient.salt, sealed })
	sealed.fill(0)
	wallet.terminate()
	await assert.rejects(wallet.openSelfieCustody(), /locked/)
	const reopened = await unlock()
	assert.deepEqual(await reopened.openSelfieCustody(), archive)
	const store = await SelfieCustody.unlock(key, 'wallet')
	const credential = Uint8Array.of(42)
	await assert.rejects(store.open(7n, Uint8Array.of(43)))
	await assert.rejects((await SelfieCustody.unlock(new Uint8Array(32), 'wallet')).open(7n, credential))
	assert.equal(await (await SelfieCustody.unlock(key, 'other')).open(7n, credential), undefined)
	const db = createStore('world-id-selfie-custody-v1', 'packages')
	const record = await get<{ ciphertext: ArrayBuffer }>(['wallet', '7'], db)
	assert.ok(record)
	await set(['wallet', '8'], record, db)
	await assert.rejects(store.open(8n, credential))
	new Uint8Array(record.ciphertext)[0] ^= 1
	await set(['wallet', '7'], record, db)
	await assert.rejects(reopened.openSelfieCustody())
	await reopened.deleteCredential(7n)
	assert.equal(await store.open(7n, credential), undefined)
})

test('a custody write failure rolls back only the newly inserted credential', async () => {
	const store = await SelfieCustody.unlock(new Uint8Array(32), 'unavailable')
	store.save = async () => { throw new Error('storage unavailable') }
	const { wallet, deleted } = fixture(SUBJECT_HEX, SUBJECT_HEX, store)
	await wallet.initializeAuthenticator(new Uint8Array(32))
	const custody = { salt: new Uint8Array(32), sealed: new Uint8Array(128) }
	await assert.rejects(wallet.storeCredential(new Uint8Array(), FACTOR_HEX, undefined, 11n, custody), /storage unavailable/)
	assert.deepEqual(deleted, [7n])
})

test('matches the enrollment protocol limits including the sealed box overhead', () => {
	const max = 8 * 1024 * 1024 + 256 * 1024 + 48
	const bytes = new Uint8Array(max + 1)
	assert.throws(() => validateSealedPackage(bytes.subarray(0, 48)))
	validateSealedPackage(bytes.subarray(0, 49))
	validateSealedPackage(bytes.subarray(0, max))
	assert.throws(() => validateSealedPackage(bytes))
})
