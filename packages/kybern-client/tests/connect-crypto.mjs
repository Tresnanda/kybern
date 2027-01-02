// The Connect primitives on Node's own crypto. The phone uses @noble: the same fixtures run on both, here and in
// `apps/mobile/tests/connect.test.mjs`.
import * as node from "node:crypto";

const raw = (key) => new Uint8Array(key);
const pkcs8 = (oid, secret) => node.createPrivateKey({ key: Buffer.concat([Buffer.from(`302e020100300506032b65${oid}04220420`, "hex"), secret]), format: "der", type: "pkcs8" });
const spki = (oid, key) => node.createPublicKey({ key: Buffer.concat([Buffer.from(`302a300506032b65${oid}032100`, "hex"), key]), format: "der", type: "spki" });
const X = "6e", ED = "70";
const publicOf = (oid, secret) => raw(node.createPublicKey(pkcs8(oid, secret)).export({ format: "der", type: "spki" }).subarray(-32));

export const nodeCrypto = {
  random: (bytes) => void node.randomFillSync(bytes),
  x25519PublicKey: (secret) => publicOf(X, secret),
  x25519: (secret, publicKey) => raw(node.diffieHellman({ privateKey: pkcs8(X, secret), publicKey: spki(X, publicKey) })),
  ed25519PublicKey: (seed) => publicOf(ED, seed),
  sign: (message, seed) => raw(node.sign(null, message, pkcs8(ED, seed))),
  verify: (signature, message, publicKey) => node.verify(null, message, spki(ED, publicKey), signature),
  seal(key, nonce, ad, plaintext) {
    const cipher = node.createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    cipher.setAAD(ad, { plaintextLength: plaintext.length });
    return raw(Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]));
  },
  open(key, nonce, ad, ciphertext) {
    const at = ciphertext.length - 16;
    const decipher = node.createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    decipher.setAAD(ad, { plaintextLength: at });
    decipher.setAuthTag(ciphertext.subarray(at));
    return raw(Buffer.concat([decipher.update(ciphertext.subarray(0, at)), decipher.final()]));
  },
  sha256: (data) => raw(node.createHash("sha256").update(data).digest()),
  hmacSha256: (key, data) => raw(node.createHmac("sha256", key).update(data).digest()),
};
