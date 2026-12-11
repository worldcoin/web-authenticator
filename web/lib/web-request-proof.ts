/** Signs the same multipart bytes and content type that signup-service receives. */
export async function signWebEnrollmentRequest(audience: string, target: string, contentType: string, body: ArrayBuffer): Promise<string> {
  const [key, digest] = await Promise.all([
    crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]),
    crypto.subtle.digest("SHA-256", body),
  ]);
  const { x, y } = await crypto.subtle.exportKey("jwk", key.publicKey);
  if (!x || !y) throw new Error("Could not prepare the browser enrollment signature.");
  const header = {
    alg: "ES256", typ: "world-id-web-request-v1+jwt", jwk: { kty: "EC", crv: "P-256", x, y },
  };
  const claims = {
    aud: audience,
    method: "PUT",
    target,
    iat: Math.floor(Date.now() / 1000),
    content_type: contentType,
    body_sha256: base64Url(new Uint8Array(digest)),
  };
  const encoder = new TextEncoder();
  const input = `${base64Url(encoder.encode(JSON.stringify(header)))}.${base64Url(encoder.encode(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, encoder.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
