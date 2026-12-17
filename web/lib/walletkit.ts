import type { SelfiePackage, SelfieCustody } from "./selfie-custody"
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

/** Owns the account session; all Rust objects remain in the published worker. */
export class WalletKit {
	private authenticator?: Authenticator
	private registration?: InitializingAuthenticator

	constructor(
		private readonly client: PublishedWalletKit,
		private readonly store: CredentialStore,
		private readonly environment: InitializeOptions['environment'],
		private region: InitializeOptions['region'],
		private readonly tenure?: WalletTenure,
		private custody?: SelfieCustody
	) {
		tenure?.lost.addEventListener("abort", () => { this.custody = undefined }, { once: true })
	}

	/** Aborts when another tab takes the wallet; the worker is already stopped by then. */
	get takenOver(): AbortSignal | undefined {
		return this.tenure?.lost
	}

	/** Makes other tabs refuse to take the wallet until the returned function is called or the wallet is closed. */
	holdBusy(): Promise<() => void> {
		return this.tenure ? this.tenure.holdBusy() : Promise.resolve(() => {})
	}

	terminate() {
		this.custody = undefined
		this.client.terminate()
		this.tenure?.release()
	}

	async close() {
		this.custody = undefined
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

	async deleteCredential(id: bigint) {
		this.currentAuthenticator()
		const custody = this.custody
		await this.store.deleteCredential(id)
		await custody?.remove(id)
	}

	selfieCustodyRecipient() {
		if (!this.custody) throw new Error('Selfie custody is locked')
		return this.custody.recipient()
	}

	async openSelfieCustody(now = nowSeconds()) {
		this.currentAuthenticator()
		if (!this.custody) throw new Error('Selfie custody is locked')
		// WalletKit orders both lookups by credential version and skips expired rows on fetch.
		const record = (await this.store.listCredentials(11n, now)).find(item => !item.isExpired)
		if (!record) return
		const credential = await this.store.fetchCredential(11n, now)
		if (!credential) return
		let bytes: Uint8Array | undefined
		try {
			bytes = await credential.toBytes()
			if (!this.custody) throw new Error('Selfie custody is locked')
			const archive = await this.custody.open(record.credentialId, bytes)
			if (!this.custody) {
				archive?.fill(0)
				throw new Error('Selfie custody is locked')
			}
			return archive
		} finally {
			bytes?.fill(0)
			credential.free()
		}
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

	enrollSelfieWithPoseGuard(config: string, sub: string, key: Uint8Array, capture: PoseGuardCapture, signal: AbortSignal) {
		return this.client.enrollSelfieWithPoseGuard(config, sub, key, capture, { signal });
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

	async storeCredential(serialized: Uint8Array, factor: string, now = nowSeconds(), expectedSchema?: bigint, custody?: SelfiePackage) {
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
			if (expectedSchema !== undefined && issuerSchemaId !== expectedSchema) {
				throw new Error('The issuer returned an unexpected credential schema')
			}
			const packages = this.custody
			if (custody && (issuerSchemaId !== 11n || !packages)) throw new Error('Cannot store selfie custody')
			const credentialId = await this.store.storeCredential(
				credential,
				blindingFactor,
				await credential.expiresAt(),
				undefined,
				now
			)
			if (custody && packages) {
				let bytes: Uint8Array | undefined
				try {
					bytes = await credential.toBytes()
					await packages.save(credentialId, bytes, custody)
				} catch (error) {
					// Retrying issuance must not leave an extra credential without its PCP.
					await this.store.deleteCredential(credentialId)
					throw error
				} finally {
					bytes?.fill(0)
				}
			}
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
