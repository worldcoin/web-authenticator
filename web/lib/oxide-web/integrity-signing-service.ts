/**
 * Modeled after iOS's `IntegritySigningService` and Oxide's
 * `IntegrityMetaRequest::signed_headers`. The browser signs the exact upload
 * bytes and content type with a fresh key for `X-Web-Request-Proof`.
 *
 * @see https://github.com/worldcoin/world-app-ios/blob/601bcdd76d8a9f1ad519f263ca49161a5a942baf/Sources/WorldAppServices/Sources/AppIntegrity/IntegritySigningService.swift#L4
 * @see https://github.com/worldcoin/oxide/blob/996154744de0dc685c21968cc3d4d76d0b9afe3f/oxide/src/integrity/mod.rs#L138
 */
export class IntegritySigningService {
  constructor(private readonly audience: string) {}

  async signedHeaders(target: string, contentType: string, body: ArrayBuffer) {
    const [key, digest] = await Promise.all([
      crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]),
      crypto.subtle.digest("SHA-256", body),
    ]);
    const { x, y } = await crypto.subtle.exportKey("jwk", key.publicKey);
    if (!x || !y) throw new Error("Could not prepare the browser enrollment signature.");
    const header = {
      alg: "ES256",
      typ: "world-id-web-request-v1+jwt",
      jwk: { kty: "EC", crv: "P-256", x, y },
    };
    const claims = {
      aud: this.audience,
      method: "PUT",
      target,
      iat: Math.floor(Date.now() / 1000),
      content_type: contentType,
      body_sha256: base64Url(new Uint8Array(digest)),
    };
    const encoder = new TextEncoder();
    const protectedHeader = base64Url(encoder.encode(JSON.stringify(header)));
    const payload = base64Url(encoder.encode(JSON.stringify(claims)));
    const input = `${protectedHeader}.${payload}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, encoder.encode(input));
    return { "X-Web-Request-Proof": `${input}.${base64Url(new Uint8Array(signature))}` };
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
