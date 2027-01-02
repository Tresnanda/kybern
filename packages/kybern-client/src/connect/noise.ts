// Noise_IK_25519_ChaChaPoly_SHA256 (noiseprotocol.org, revision 34) and nothing else of Noise: one pattern, no PSK, no
// rekey. The names follow the specification's sections 5.1 to 5.3 so the two can be read side by side.
//
// The pattern, where the peer already knows the host's static key:
//   <- s
//   ...
//   -> e, es, s, ss
//   <- e, ee, se
import { concat, utf8 } from "./bytes.ts";
import { randomSecret, type ConnectCrypto } from "./crypto.ts";

const PROTOCOL = utf8("Noise_IK_25519_ChaChaPoly_SHA256");
const EMPTY: Uint8Array = new Uint8Array(0);
const KEY = 32;
const TAG = 16;
/** A Noise message is at most this long, tag included. */
export const MAX_NOISE_MESSAGE = 65_535;

export interface KeyPair {
  secret: Uint8Array;
  publicKey: Uint8Array;
}

export class CipherState {
  private readonly crypto: ConnectCrypto;
  private readonly key: Uint8Array;
  private readonly nonce = new Uint8Array(12);
  private readonly view = new DataView(this.nonce.buffer);
  private n = 0;
  private failed = false;

  constructor(crypto: ConnectCrypto, key: Uint8Array) {
    this.crypto = crypto;
    this.key = key;
  }

  /** 32 zero bits, then the counter as a little-endian 64-bit number. Each value is used once. */
  private next(): Uint8Array {
    if (this.failed || this.n >= Number.MAX_SAFE_INTEGER) throw new Error("This key can no longer be used");
    this.view.setUint32(4, this.n >>> 0, true);
    this.view.setUint32(8, Math.floor(this.n / 2 ** 32), true);
    this.n++;
    return this.nonce;
  }

  encrypt(plaintext: Uint8Array, ad: Uint8Array = EMPTY): Uint8Array {
    return this.crypto.seal(this.key, this.next(), ad, plaintext);
  }

  /** After one failure every later call fails: nothing may be read past a message that was tampered with. */
  decrypt(ciphertext: Uint8Array, ad: Uint8Array = EMPTY): Uint8Array {
    const nonce = this.next();
    try {
      if (ciphertext.length < TAG) throw new Error("Too short");
      return this.crypto.open(this.key, nonce, ad, ciphertext);
    } catch {
      this.failed = true;
      throw new Error("A message could not be decrypted");
    }
  }
}

/** The keys both sides hold after the handshake. */
export interface TransportKeys {
  send: CipherState;
  receive: CipherState;
  /** The handshake hash: the same on both sides, and different for every handshake. */
  hash: Uint8Array;
}

/** Called between the slow steps (each Diffie-Hellman takes tens of milliseconds on a phone) to let the app draw. */
export type Pause = () => void | Promise<void>;

export interface HandshakeOptions {
  crypto: ConnectCrypto;
  prologue: Uint8Array;
  static: KeyPair;
  /** The host's static key. The peer must have it; the host learns the peer's from message 1. */
  remoteStatic?: Uint8Array;
  /** Fixtures and vectors only. Every real handshake makes a fresh one. */
  ephemeral?: KeyPair;
  pause?: Pause;
}

class Handshake {
  protected readonly crypto: ConnectCrypto;
  protected readonly s: KeyPair;
  protected readonly e: KeyPair;
  private readonly pause: Pause;
  private ck: Uint8Array;
  private h: Uint8Array;
  private cipher: CipherState | undefined;

  constructor(options: HandshakeOptions, hostStatic: Uint8Array) {
    this.crypto = options.crypto;
    this.s = options.static;
    this.e = options.ephemeral ?? keyPair(options.crypto);
    this.pause = options.pause ?? (() => {});
    // The protocol name is exactly 32 bytes long, so it is the first hash as it is.
    this.h = PROTOCOL;
    this.ck = PROTOCOL;
    this.mixHash(options.prologue);
    this.mixHash(hostStatic);
  }

  protected mixHash(data: Uint8Array) {
    this.h = this.crypto.sha256(concat(this.h, data));
  }

  private hkdf(input: Uint8Array): [Uint8Array, Uint8Array] {
    const temp = this.crypto.hmacSha256(this.ck, input);
    const one = this.crypto.hmacSha256(temp, Uint8Array.of(1));
    const two = this.crypto.hmacSha256(temp, concat(one, Uint8Array.of(2)));
    return [one, two];
  }

  protected async mixDh(secret: Uint8Array, publicKey: Uint8Array) {
    await this.pause();
    const shared = this.crypto.x25519(secret, publicKey);
    if (shared.every((byte) => byte === 0)) throw new Error("The other side sent an unusable key");
    const [ck, key] = this.hkdf(shared);
    this.ck = ck;
    this.cipher = new CipherState(this.crypto, key);
  }

  protected seal(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher!.encrypt(plaintext, this.h);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  protected open(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher!.decrypt(ciphertext, this.h);
    this.mixHash(ciphertext);
    return plaintext;
  }

  /** The two transport keys: the first is the peer's to send with. */
  protected split(): [CipherState, CipherState] {
    const [one, two] = this.hkdf(EMPTY);
    return [new CipherState(this.crypto, one), new CipherState(this.crypto, two)];
  }

  protected get hash() {
    return this.h;
  }
}

/** The side that dials: `write` message 1, then `read` message 2. */
export class PeerHandshake extends Handshake {
  private readonly rs: Uint8Array;

  constructor(options: HandshakeOptions & { remoteStatic: Uint8Array }) {
    super(options, options.remoteStatic);
    this.rs = options.remoteStatic;
  }

  async write(payload: Uint8Array): Promise<Uint8Array> {
    this.mixHash(this.e.publicKey);
    await this.mixDh(this.e.secret, this.rs); // es
    const s = this.seal(this.s.publicKey);
    await this.mixDh(this.s.secret, this.rs); // ss
    return concat(this.e.publicKey, s, this.seal(payload));
  }

  async read(message: Uint8Array): Promise<{ payload: Uint8Array; keys: TransportKeys }> {
    if (message.length < KEY + TAG || message.length > MAX_NOISE_MESSAGE) throw new Error("A handshake message has the wrong length");
    const re = message.slice(0, KEY);
    this.mixHash(re);
    await this.mixDh(this.e.secret, re); // ee
    await this.mixDh(this.s.secret, re); // se
    const payload = this.open(message.slice(KEY));
    const [send, receive] = this.split();
    return { payload, keys: { send, receive, hash: this.hash } };
  }
}

/** The side that answers. Here for the tests' host and the fixtures; on a computer the daemon's Rust does this. */
export class HostHandshake extends Handshake {
  private rs = EMPTY;
  private re = EMPTY;

  constructor(options: HandshakeOptions) {
    super(options, options.static.publicKey);
  }

  async read(message: Uint8Array): Promise<{ payload: Uint8Array; peerStatic: Uint8Array }> {
    if (message.length < KEY + KEY + TAG + TAG || message.length > MAX_NOISE_MESSAGE) throw new Error("A handshake message has the wrong length");
    this.re = message.slice(0, KEY);
    this.mixHash(this.re);
    await this.mixDh(this.s.secret, this.re); // es
    this.rs = this.open(message.slice(KEY, KEY + KEY + TAG));
    await this.mixDh(this.s.secret, this.rs); // ss
    return { payload: this.open(message.slice(KEY + KEY + TAG)), peerStatic: this.rs };
  }

  async write(payload: Uint8Array): Promise<{ message: Uint8Array; keys: TransportKeys }> {
    this.mixHash(this.e.publicKey);
    await this.mixDh(this.e.secret, this.re); // ee
    await this.mixDh(this.e.secret, this.rs); // se
    const message = concat(this.e.publicKey, this.seal(payload));
    const [receive, send] = this.split();
    return { message, keys: { send, receive, hash: this.hash } };
  }
}

export function keyPair(crypto: ConnectCrypto, secret: Uint8Array = randomSecret(crypto)): KeyPair {
  return { secret, publicKey: crypto.x25519PublicKey(secret) };
}

/** What both sides mix in first, so a handshake for one host and peer is worthless for any other. */
export function connectPrologue(hostId: string, peerId: string): Uint8Array {
  return utf8(`kybern-connect-v1\0${hostId}\0${peerId}`);
}
