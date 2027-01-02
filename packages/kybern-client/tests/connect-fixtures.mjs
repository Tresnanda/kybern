// Runs `fixtures/connect/*.json` on a set of primitives: both handshake messages and every relay message must come out
// byte for byte, and read back to the same frames. Used here on Node's crypto and by the phone's tests on @noble.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { concat, fromHex, fromUtf8, toHex, utf8 } from "../src/connect/bytes.ts";
import { FrameReader, encodeFrame, splitRecords } from "../src/connect/frames.ts";
import { HostHandshake, PeerHandshake, connectPrologue, keyPair } from "../src/connect/noise.ts";

const at = (path) => new URL(path, import.meta.url);
export const vectors = JSON.parse(readFileSync(at("./fixtures/noise-ik.json"), "utf8")).vectors;
export const fixtureFiles = ["channel-ts.json", "channel.json"].map((name) => ({ name, url: at(`../../../fixtures/connect/${name}`) })).filter(({ url }) => existsSync(url));

const pair = (crypto, hex) => keyPair(crypto, fromHex(hex));

export async function checkVector(crypto, vector) {
  const peer = new PeerHandshake({ crypto, prologue: fromHex(vector.init_prologue), static: pair(crypto, vector.init_static), ephemeral: pair(crypto, vector.init_ephemeral), remoteStatic: fromHex(vector.init_remote_static) });
  const host = new HostHandshake({ crypto, prologue: fromHex(vector.resp_prologue), static: pair(crypto, vector.resp_static), ephemeral: pair(crypto, vector.resp_ephemeral) });
  const [one, two, ...transport] = vector.messages;
  const first = await peer.write(fromHex(one.payload));
  assert.equal(toHex(first), one.ciphertext);
  const read = await host.read(first);
  assert.equal(toHex(read.payload), one.payload);
  assert.equal(toHex(read.peerStatic), toHex(crypto.x25519PublicKey(fromHex(vector.init_static))));
  const answer = await host.write(fromHex(two.payload));
  assert.equal(toHex(answer.message), two.ciphertext);
  const done = await peer.read(answer.message);
  assert.equal(toHex(done.payload), two.payload);
  if (vector.handshake_hash) assert.equal(toHex(done.keys.hash), vector.handshake_hash);
  assert.equal(toHex(done.keys.hash), toHex(answer.keys.hash));
  transport.forEach((message, index) => {
    const [from, to] = index % 2 ? [answer.keys, done.keys] : [done.keys, answer.keys];
    assert.equal(toHex(from.send.encrypt(fromHex(message.payload))), message.ciphertext);
    assert.equal(toHex(to.receive.decrypt(fromHex(message.ciphertext))), message.payload);
  });
}

export async function checkFixture(crypto, fixture) {
  const prologue = connectPrologue(fixture.host_id, fixture.peer_id);
  const hostStatic = pair(crypto, fixture.host_static_private);
  const peer = new PeerHandshake({ crypto, prologue, static: pair(crypto, fixture.peer_static_private), ephemeral: pair(crypto, fixture.peer_ephemeral_private), remoteStatic: hostStatic.publicKey });
  const host = new HostHandshake({ crypto, prologue, static: hostStatic, ephemeral: pair(crypto, fixture.host_ephemeral_private) });
  assert.equal(toHex(await peer.write(utf8(fixture.payload1))), fixture.message1);
  assert.equal(fromUtf8((await host.read(fromHex(fixture.message1))).payload), fixture.payload1);
  const answer = await host.write(utf8(fixture.payload2));
  assert.equal(toHex(answer.message), fixture.message2);
  const done = await peer.read(fromHex(fixture.message2));
  assert.equal(fromUtf8(done.payload), fixture.payload2);
  for (const [messages, from, to] of [
    [fixture.peer_to_host, done.keys, answer.keys],
    [fixture.host_to_peer, answer.keys, done.keys],
  ]) {
    const reader = new FrameReader();
    for (const { frames, message } of messages) {
      const records = splitRecords(fromHex(message));
      const read = [];
      const plain = [];
      for (const record of records) {
        plain.push(to.receive.decrypt(record));
        for (const frame of reader.push(plain.at(-1))) read.push({ type: frame.type, stream: frame.stream, body: toHex(frame.body) });
      }
      assert.deepEqual(read, frames);
      // The other way round: the same records, sealed here, are the same bytes.
      const sealed = plain.flatMap((part) => {
        const record = from.send.encrypt(part);
        return [Uint8Array.of(record.length >> 8, record.length & 0xff), record];
      });
      assert.equal(toHex(concat(...sealed)), message);
      assert.equal(toHex(concat(...plain)), toHex(concat(...frames.map((frame) => encodeFrame(frame.type, frame.stream, fromHex(frame.body))))));
    }
  }
}
