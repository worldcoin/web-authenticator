import { sha256 } from "viem";
import { createStore, del, get, set } from "idb-keyval";

const records = createStore("world-id-selfie-custody-v1", "packages");
const encoder = new TextEncoder();
// selfie-enrollment/api-types: the archive limit plus the ephemeral key and authenticator.
const SEALED_BOX_OVERHEAD = 32 + 16;
const MAX_ENCRYPTED_PCP_BYTES = 8 * 1024 * 1024 + 256 * 1024 + SEALED_BOX_OVERHEAD;
const RECIPIENT = encoder.encode("world-id/web-authenticator/selfie-recipient/v1");
const STORAGE = encoder.encode("world-id/web-authenticator/selfie-custody/v1");

export type SelfiePackage = { salt: Uint8Array<ArrayBuffer>; sealed: Uint8Array<ArrayBuffer> };
type StoredPackage = { salt: Uint8Array<ArrayBuffer>; iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };

export function validateSealedPackage(sealed: Uint8Array) {
  if (sealed.length <= SEALED_BOX_OVERHEAD || sealed.length > MAX_ENCRYPTED_PCP_BYTES) throw new Error("Invalid selfie custody package.");
}

async function box() {
  const { default: sodium } = await import("libsodium-wrappers");
  await sodium.ready;
  return sodium;
}

/** WalletKit Web can write associated data but cannot read it back yet. */
export class SelfieCustody {
  private constructor(private readonly root: string, private readonly material: CryptoKey, private readonly key: CryptoKey) {}

  static async unlock(databaseKey: Uint8Array<ArrayBuffer>, root: string) {
    const material = await crypto.subtle.importKey("raw", databaseKey, "HKDF", false, ["deriveKey", "deriveBits"]);
    const key = await crypto.subtle.deriveKey({
      name: "HKDF", hash: "SHA-256", salt: encoder.encode(root), info: STORAGE,
    }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    return new SelfieCustody(root, material, key);
  }

  /** A fresh X25519 recipient per capture. Only the public salt survives the call. */
  async recipient() {
    const sodium = await box();
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const secret = await this.secret(salt);
    try {
      return { salt, publicKey: sodium.crypto_scalarmult_base(secret) };
    } finally {
      secret.fill(0);
    }
  }

  async save(id: bigint, credential: Uint8Array, { salt, sealed }: SelfiePackage) {
    validateSealedPackage(sealed);
    if (salt.length !== 32) throw new Error("Invalid selfie custody salt.");
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = binding(id, credential, salt);
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, this.key, sealed);
    await set([this.root, String(id)], { salt, iv, ciphertext }, records);
  }

  remove(id: bigint) {
    return del([this.root, String(id)], records);
  }

  /** Returns the original compressed Face PCP. The caller owns and must clear the bytes. */
  async open(id: bigint, credential: Uint8Array): Promise<Uint8Array | undefined> {
    const record = await get<StoredPackage>([this.root, String(id)], records);
    if (record === undefined) return;
    if (!(record?.salt instanceof Uint8Array) || record.salt.length !== 32 ||
        !(record.iv instanceof Uint8Array) || record.iv.length !== 12 ||
        !(record.ciphertext instanceof ArrayBuffer) || record.ciphertext.byteLength <= SEALED_BOX_OVERHEAD + 16 ||
        record.ciphertext.byteLength > MAX_ENCRYPTED_PCP_BYTES + 16) {
      throw new Error("Invalid stored selfie custody package.");
    }
    const { iv, salt, ciphertext } = record;
    const additionalData = binding(id, credential, salt);
    const sealed = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, this.key, ciphertext));
    const sodium = await box();
    const secret = await this.secret(salt);
    try {
      return sodium.crypto_box_seal_open(sealed, sodium.crypto_scalarmult_base(secret), secret);
    } finally {
      secret.fill(0);
      sealed.fill(0);
    }
  }

  private async secret(salt: Uint8Array<ArrayBuffer>) {
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: RECIPIENT }, this.material, 256));
  }
}

function binding(id: bigint, credential: Uint8Array, salt: Uint8Array) {
  const digest = sha256(credential, "bytes");
  const bytes = new Uint8Array(8 + 32 + digest.byteLength);
  new DataView(bytes.buffer).setBigUint64(0, id);
  bytes.set(salt, 8);
  bytes.set(digest, 40);
  return bytes;
}
