import { x25519 } from '@noble/curves/ed25519'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { isCanonicalSubject } from './enrollment-contract'
import { logIndexerRegionFallback } from './flow-logging'
import type { WalletRegion } from "../../config/environment";
import type { PoseGuardCapture } from "./poseguard/types";
import type { WalletTenure } from "./tab-handoff";
import {
	type Authenticator,
	type CredentialStore,
	type EmbeddedZkArtifacts,
	type FieldElement,
	type InitializingAuthenticator,
	type InitializeOptions as WorkerOptions,
	type WalletKit as PublishedWalletKit,
} from '@worldcoin/walletkit-web'
import { parseProofResponse } from './proof-response'
export type { RecoveryData, RegistrationStatus } from '@worldcoin/walletkit-web'
export type { CredentialRecord as CredentialMetadata } from '@worldcoin/walletkit-web'

export interface InitializeOptions extends WorkerOptions {
	databaseKey: Uint8Array
	storageId: string
	environment: 'staging' | 'production'
	region: WalletRegion
}

const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000))

// Reproduce the same X25519 recipient on unlock without retaining the seed or private key.
function deriveFacePcpPublicKey(seed: Uint8Array) {
	const info = new TextEncoder().encode('world-id/web-authenticator/face-custody/v1')
	const secret = hkdf(sha256, seed, undefined, info, 32)
	try {
		return x25519.getPublicKey(secret)
	} finally {
		secret.fill(0)
	}
}

/** Owns the account session; all Rust objects remain in the published worker. */
export class WalletKit {
	private authenticator?: Authenticator
	private facePcpPublicKey?: Uint8Array
	private registration?: InitializingAuthenticator

	constructor(
		private readonly client: PublishedWalletKit,
		private readonly store: CredentialStore,
		private readonly environment: InitializeOptions['environment'],
		private region: InitializeOptions['region'],
		private readonly tenure?: WalletTenure
	) {}

	/** Aborts when another tab takes the wallet; the worker is already stopped by then. */
	get takenOver(): AbortSignal | undefined {
		return this.tenure?.lost
	}

	/** Makes other tabs refuse to take the wallet until the returned function is called or the wallet is closed. */
	holdBusy(): Promise<() => void> {
		return this.tenure ? this.tenure.holdBusy() : Promise.resolve(() => {})
	}

	terminate() {
		this.client.terminate()
		this.tenure?.release()
	}

	async close() {
		try {
			await this.client.close()
		} finally {
			this.tenure?.release()
		}
	}

	recoveryDataFromSeed(seed: Uint8Array) {
		return this.client.recoveryDataFromSeed(seed)
	}

	async register(seed: Uint8Array) {
		if (this.registration) throw new Error('Registration already started')
		this.registration = await this.client.InitializingAuthenticator.registerWithDefaults(
			seed,
			undefined,
			this.environment,
			this.region,
			undefined
		)
	}

	pollRegistration() {
		if (!this.registration) throw new Error('Start registration first')
		return this.registration.pollStatus()
	}

	async initializeAuthenticator(seed: Uint8Array, now = nowSeconds()) {
		if (this.authenticator) throw new Error('Authenticator already initialized')
		const facePcpPublicKey = deriveFacePcpPublicKey(seed)
		const artifacts = await this.client.EmbeddedZkArtifacts.new()
		let authenticator: Authenticator | undefined
		try {
			authenticator = await this.openAuthenticator(seed, artifacts).catch(error => {
				// The region is a guess from the device time zone. If that region's indexer cannot answer
				// the account lookup, retry once in the US default.
				if (this.region === 'us' || !isNetworkError(error)) throw error
				logIndexerRegionFallback(this.region)
				this.region = 'us'
				return this.openAuthenticator(seed, artifacts)
			})
			await authenticator.initStorage(now)
			this.facePcpPublicKey = facePcpPublicKey
			this.authenticator = authenticator
		} catch (error) {
			authenticator?.free()
			throw error
		} finally {
			artifacts.free()
		}
	}

	private openAuthenticator(seed: Uint8Array, artifacts: EmbeddedZkArtifacts) {
		return this.client.Authenticator.initWithDefaults(
			seed,
			undefined,
			this.environment,
			this.region,
			artifacts,
			this.store
		)
	}

	private currentAuthenticator() {
		if (!this.authenticator) throw new Error('Initialize the authenticator first')
		return this.authenticator
	}

	listCredentials(now = nowSeconds()) {
		this.currentAuthenticator()
		return this.store.listCredentials(undefined, now)
	}

	deleteCredential(id: bigint) {
		this.currentAuthenticator()
		return this.store.deleteCredential(id)
	}

	async prepareCredential(issuerSchemaId: bigint) {
		const authenticator = this.currentAuthenticator()
		const factor = await authenticator.generateCredentialBlindingFactorRemote(issuerSchemaId)
		let sub: FieldElement | undefined
		try {
			sub = await authenticator.computeCredentialSub(factor)
			const sdkHex = await sub.toHexString()
			const subject = sdkHex.replace(/^0x0+/, '0x')
			if (sdkHex.length > 66 || !isCanonicalSubject(subject)) {
				throw new Error('WalletKit returned an invalid enrollment subject.')
			}
			return { blindingFactor: await factor.toHexString(), sub: subject }
		} finally {
			sub?.free()
			factor.free()
		}
	}

	enrollSelfieWithPoseGuard(config: string, sub: string, capture: PoseGuardCapture, signal: AbortSignal) {
		if (!this.facePcpPublicKey) throw new Error('Initialize the authenticator first')
		return this.client.enrollSelfieWithPoseGuard(config, sub, this.facePcpPublicKey.slice(), capture, { signal });
	}

	async proveCredentialSub(nonce: string, context: string, factor: string, sub: string, now = nowSeconds()) {
		const authenticator = this.currentAuthenticator()
		if (!isCanonicalSubject(sub)) throw new Error('Invalid enrollment subject.')
		const sdkSub = `0x${sub.slice(2).padStart(64, '0')}`
		const fields: FieldElement[] = []
		try {
			for (const value of [nonce, context, factor, sdkSub]) {
				fields.push(await this.client.FieldElement.tryFromHexString(value))
			}
			const [nonceField, contextField, factorField, subField] = fields
			return await authenticator.proveCredentialSub(nonceField, contextField, factorField, subField, now)
		} finally {
			for (const field of fields) field.free()
		}
	}

	async storeCredential(serialized: Uint8Array, factor: string, associatedData: Uint8Array, expectedSchema: bigint, now = nowSeconds()) {
		const authenticator = this.currentAuthenticator()
		const credential = await this.client.Credential.fromBytes(serialized)
		let blindingFactor: FieldElement | undefined
		let expectedSub: FieldElement | undefined
		let actualSub: FieldElement | undefined
		try {
			blindingFactor = await this.client.FieldElement.tryFromHexString(factor)
			expectedSub = await authenticator.computeCredentialSub(blindingFactor)
			actualSub = await credential.sub()
			if ((await expectedSub.toHexString()) !== (await actualSub.toHexString())) {
				throw new Error('Credential subject does not match this authenticator')
			}
			const issuerSchemaId = await credential.issuerSchemaId()
			if (issuerSchemaId !== expectedSchema) {
				throw new Error('The issuer returned an unexpected credential schema')
			}
			const credentialId = await this.store.storeCredential(
				credential,
				blindingFactor,
				await credential.expiresAt(),
				associatedData,
				now
			)
			return { credentialId, issuerSchemaId }
		} finally {
			actualSub?.free()
			expectedSub?.free()
			blindingFactor?.free()
			credential.free()
		}
	}

	async generateProof(json: string, now = nowSeconds()) {
		const authenticator = this.currentAuthenticator()
		const request = await this.client.ProofRequest.fromJson(json)
		try {
			const response = await authenticator.generateProof(request, now)
			try {
				const result = parseProofResponse(await response.toJson())
				for (const item of result.responses) {
					if (String(item.issuer_schema_id) !== '11') continue
					const credential = await this.store.fetchCredential(BigInt(11), now)
					try {
						const claims = await credential?.claimsHex()
						if (!claims?.length) throw new Error('Selfie credential score is unavailable')
						// Preserve schema-11 z-score disclosure; this does not assert user presence.
						item.claims = [claims[0]]
					} finally {
						credential?.free()
					}
				}
				return JSON.stringify(result)
			} finally {
				response.free()
			}
		} finally {
			request.free()
		}
	}
}

/** WalletKit reports transport failures and non-success indexer responses as `NetworkError`. */
function isNetworkError(error: unknown) {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === 'NetworkError'
}
