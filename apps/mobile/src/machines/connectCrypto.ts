// Kybern Connect's primitives on @noble: audited, plain JavaScript, and @noble/curves already checks the machines'
// signatures (`proof.ts`). Hermes has neither Web Crypto nor a random source, so the app hands in expo-crypto's.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { ConnectCrypto } from "../../../../packages/kybern-client/src/connect/crypto";

export function nobleConnectCrypto(random: ConnectCrypto["random"]): ConnectCrypto {
  return {
    random,
    x25519PublicKey: (secret) => x25519.getPublicKey(secret),
    x25519: (secret, publicKey) => x25519.getSharedSecret(secret, publicKey),
    ed25519PublicKey: (seed) => ed25519.getPublicKey(seed),
    sign: (message, seed) => ed25519.sign(message, seed),
    // Strict (RFC 8032): the lenient rule also takes signatures no honest signer makes.
    verify: (signature, message, publicKey) => ed25519.verify(signature, message, publicKey, { zip215: false }),
    seal: (key, nonce, ad, plaintext) => chacha20poly1305(key, nonce, ad).encrypt(plaintext),
    open: (key, nonce, ad, ciphertext) => chacha20poly1305(key, nonce, ad).decrypt(ciphertext),
    sha256: (data) => sha256(data),
    hmacSha256: (key, data) => hmac(sha256, key, data),
  };
}
