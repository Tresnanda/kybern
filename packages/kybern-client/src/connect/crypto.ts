// The primitives the channel and the signed calls need, handed in by the app like the identity check's `verifyProof`:
// this package has no dependencies of its own. The phone binds them to @noble (`apps/mobile/src/machines/connectCrypto.ts`);
// the tests here bind them to Node's crypto, so the two implementations check each other on the same fixtures.

export interface ConnectCrypto {
  /** Fills `bytes` from the platform's secure source. Throws when there is none. */
  random(bytes: Uint8Array<ArrayBuffer>): void;
  x25519PublicKey(secret: Uint8Array): Uint8Array;
  /** Throws, or answers all zeros, for a public key of low order; both are refused. */
  x25519(secret: Uint8Array, publicKey: Uint8Array): Uint8Array;
  ed25519PublicKey(seed: Uint8Array): Uint8Array;
  sign(message: Uint8Array, seed: Uint8Array): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
  /** ChaCha20-Poly1305 (RFC 8439); the result ends in the 16-byte tag. */
  seal(key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, plaintext: Uint8Array): Uint8Array;
  /** Throws when the tag does not match. */
  open(key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array;
}

/** 32 secret bytes. A source that leaves them empty is an error: a key must never be predictable. */
export function randomSecret(crypto: ConnectCrypto): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.random(bytes);
  if (bytes.every((byte) => byte === 0)) throw new Error("This device has no secure random source");
  return bytes;
}
