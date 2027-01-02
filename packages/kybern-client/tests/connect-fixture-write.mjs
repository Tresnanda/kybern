// Writes `fixtures/connect/channel-ts.json`: `node --experimental-strip-types packages/kybern-client/tests/connect-fixture-write.mjs`.
// Keys are derived from the case's name, so writing it again changes nothing.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { concat, fromHex, toHex, utf8 } from "../src/connect/bytes.ts";
import { FRAME, encodeFrame, sealMessage } from "../src/connect/frames.ts";
import { HostHandshake, PeerHandshake, connectPrologue, keyPair } from "../src/connect/noise.ts";
import { nodeCrypto as crypto } from "./connect-crypto.mjs";

const json = (value) => utf8(JSON.stringify(value));
const credit = (n) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const bytes = (length, seed) => Uint8Array.from({ length }, (_, i) => (i * 31 + seed * 17) & 255);
const open = (stream, value) => ({ type: FRAME.open, stream, body: json(value) });

const cases = [
  {
    name: "a device says hello and hears back",
    payload1: '{"v":1}',
    payload2: '{"v":1}',
    record: 16384,
    peer: [[open(1, { kind: "ws", path: "/ws", headers: [["authorization", "Bearer token"]] }), { type: FRAME.text, stream: 1, body: utf8('{"jsonrpc":"2.0","id":1,"method":"daemon.info","params":{}}') }]],
    host: [[{ type: FRAME.text, stream: 1, body: utf8('{"jsonrpc":"2.0","id":1,"result":{"hostname":"kücken 🐣"}}') }], [{ type: FRAME.credit, stream: 1, body: credit(2097152) }, { type: FRAME.end, stream: 1, body: new Uint8Array(0) }]],
  },
  {
    name: "an upload from a scanned link, its frames split over records",
    payload1: '{"v":1,"invite":"c2Nhbm5lZC1zZWNyZXQ"}',
    payload2: '{"v":1}',
    record: 700,
    peer: [
      [open(3, { kind: "http", method: "POST", path: "/assets?x=1", headers: [["content-type", "image/png"]] }), { type: FRAME.binary, stream: 3, body: bytes(3000, 1) }],
      [{ type: FRAME.binary, stream: 3, body: bytes(1, 2) }, { type: FRAME.end, stream: 3, body: new Uint8Array(0) }],
    ],
    host: [
      [{ type: FRAME.head, stream: 3, body: json({ status: 200, headers: [["content-type", "application/json"]] }) }, { type: FRAME.binary, stream: 3, body: bytes(1500, 3) }, { type: FRAME.end, stream: 3, body: new Uint8Array(0) }],
    ],
  },
  {
    name: "a record boundary inside a frame header, and streams side by side",
    payload1: '{"v":1}',
    payload2: '{"v":1}',
    record: 64,
    peer: [
      [
        { type: FRAME.binary, stream: 5, body: bytes(50, 4) },
        { type: FRAME.text, stream: 4294967295, body: utf8("the largest stream number") },
        { type: FRAME.reset, stream: 5, body: json({ code: "cancelled" }) },
      ],
    ],
    host: [[{ type: FRAME.reset, stream: 7, body: json({ code: "too_big" }) }, { type: FRAME.text, stream: 9, body: new Uint8Array(0) }]],
  },
  { name: "a machine that does not know the device", payload1: '{"v":1}', payload2: '{"v":1,"error":"unknown_peer"}', record: 16384, peer: [], host: [] },
];

const secret = (name, what) => createHash("sha256").update(`${what}|${name}`).digest("hex");

async function write(each, index) {
  const ids = { host_id: `machine-${index}`, peer_id: `phone-${index}` };
  const keys = {
    host_static_private: secret(each.name, "host static"),
    peer_static_private: secret(each.name, "peer static"),
    host_ephemeral_private: secret(each.name, "host ephemeral"),
    peer_ephemeral_private: secret(each.name, "peer ephemeral"),
  };
  const pair = (hex) => keyPair(crypto, fromHex(hex));
  const prologue = connectPrologue(ids.host_id, ids.peer_id);
  const hostStatic = pair(keys.host_static_private);
  const peer = new PeerHandshake({ crypto, prologue, static: pair(keys.peer_static_private), ephemeral: pair(keys.peer_ephemeral_private), remoteStatic: hostStatic.publicKey });
  const host = new HostHandshake({ crypto, prologue, static: hostStatic, ephemeral: pair(keys.host_ephemeral_private) });
  const message1 = await peer.write(utf8(each.payload1));
  await host.read(message1);
  const answer = await host.write(utf8(each.payload2));
  const done = await peer.read(answer.message);
  const messages = (groups, cipher) =>
    Promise.all(
      groups.map(async (frames) => ({
        frames: frames.map((frame) => ({ ...frame, body: toHex(frame.body) })),
        message: toHex(await sealMessage(cipher, concat(...frames.map((frame) => encodeFrame(frame.type, frame.stream, frame.body))), undefined, each.record)),
      })),
    );
  return {
    name: each.name, ...ids, ...keys, payload1: each.payload1, payload2: each.payload2, message1: toHex(message1), message2: toHex(answer.message),
    peer_to_host: await messages(each.peer, done.keys.send),
    host_to_peer: await messages(each.host, answer.keys.send),
  };
}

const out = { cases: [] };
for (const [index, each] of cases.entries()) out.cases.push(await write(each, index + 1));
writeFileSync(new URL("../../../fixtures/connect/channel-ts.json", import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
