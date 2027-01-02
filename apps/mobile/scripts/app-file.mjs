// The files one update track offers on GitHub, from a finished APK (RELEASING.md, "The phone app"):
//   node scripts/app-file.mjs dev <path to the APK>      → dist/mobile-android-dev/{kybern.apk,kybern.apk.sha256,kybern.json}
//   node scripts/app-file.mjs stable <path to the APK>   → dist/mobile-android/…
// Everything in kybern.json is read from the APK, and an APK that isn't Kybern's released one is refused. It uploads nothing.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";

export const TRACKS = {
  stable: { tag: "mobile-android", channel: "preview" },
  dev: { tag: "mobile-android-dev", channel: "dev" },
};
const PACKAGE = "dev.kybern.mobile";
/** The same certificate as `ANDROID_APP` in `services/connect/src/worker.ts`. */
export const CERTIFICATE = "D9:5E:D1:BB:43:7B:04:DD:93:AD:28:0D:F0:C6:8A:A9:DA:91:36:39:0B:88:6F:85:CD:E8:FF:A9:2B:41:FE:08";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Where the zip's list of files starts and how many there are. */
function directory(apk) {
  const end = apk.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) throw new Error("This file is not an APK.");
  return { start: apk.readUInt32LE(end + 16), count: apk.readUInt16LE(end + 10) };
}

function unzip(apk, name) {
  let { start: at, count } = directory(apk);
  for (; count; count--) {
    const [packed, nameLength, extra, comment] = [apk.readUInt32LE(at + 20), apk.readUInt16LE(at + 28), apk.readUInt16LE(at + 30), apk.readUInt16LE(at + 32)];
    if (apk.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const local = apk.readUInt32LE(at + 42);
      const from = local + 30 + apk.readUInt16LE(local + 26) + apk.readUInt16LE(local + 28);
      const bytes = apk.subarray(from, from + packed);
      return apk.readUInt16LE(at + 10) === 0 ? bytes : inflateRawSync(bytes);
    }
    at += 46 + nameLength + extra + comment;
  }
  throw new Error(`The APK has no ${name}.`);
}

/** The ids of the Android attributes asked for below; an optimized manifest keeps the ids and drops the names. */
const ATTRIBUTES = { 0x0101021b: "versionCode", 0x0101021c: "versionName", 0x01010003: "name", 0x01010024: "value" };

/** Every element of Android's binary XML, with its attributes. */
function elements(xml) {
  const strings = [];
  let ids = [];
  const found = [];
  for (let at = xml.readUInt16LE(2); at < xml.length; at += xml.readUInt32LE(at + 4)) {
    const type = xml.readUInt16LE(at);
    if (type === 0x0001) {
      const [count, utf8, base] = [xml.readUInt32LE(at + 8), xml.readUInt32LE(at + 16) & 0x100, at + xml.readUInt32LE(at + 20)];
      for (let i = 0; i < count; i++) {
        let from = base + xml.readUInt32LE(at + 28 + i * 4);
        if (utf8) {
          from += xml[from] & 0x80 ? 2 : 1; // the length in characters, then the one in bytes
          const length = xml[from] & 0x80 ? ((xml[from++] & 0x7f) << 8) | xml[from] : xml[from];
          strings.push(xml.toString("utf8", from + 1, from + 1 + length));
        } else {
          let length = xml.readUInt16LE(from);
          if (length & 0x8000) length = ((length & 0x7fff) << 16) | xml.readUInt16LE((from += 2));
          strings.push(xml.toString("utf16le", from + 2, from + 2 + length * 2));
        }
      }
    } else if (type === 0x0180) {
      ids = Array.from({ length: (xml.readUInt32LE(at + 4) - 8) / 4 }, (_, i) => xml.readUInt32LE(at + 8 + i * 4));
    } else if (type === 0x0102) {
      const attributes = {};
      const [first, size, count] = [at + 16 + xml.readUInt16LE(at + 24), xml.readUInt16LE(at + 26), xml.readUInt16LE(at + 28)];
      for (let i = 0; i < count; i++) {
        const from = first + i * size;
        const name = xml.readUInt32LE(from + 4);
        const text = xml[from + 15] === 0x03;
        attributes[ATTRIBUTES[ids[name]] ?? strings[name]] = text ? strings[xml.readUInt32LE(from + 16)] : xml.readUInt32LE(from + 16);
      }
      found.push({ tag: strings[xml.readUInt32LE(at + 20)], attributes });
    }
  }
  return found;
}

/** A length and that many bytes, one after the other: how the signing block holds its lists. */
function* parts(bytes) {
  for (let at = 0; at + 4 <= bytes.length; at += 4 + bytes.readUInt32LE(at)) yield bytes.subarray(at + 4, at + 4 + bytes.readUInt32LE(at));
}

/**
 * The certificate of every signer in the APK Signature Scheme v2, v3 and v3.1 blocks, which lie before the zip's list of files:
 * https://source.android.com/docs/security/features/apksigning/v2. Android checks the signature itself when it installs the file.
 */
function certificates(apk) {
  const { start } = directory(apk);
  const found = [];
  if (apk.toString("latin1", start - 16, start) !== "APK Sig Block 42") return found;
  for (let at = start - apk.readUInt32LE(start - 24); at < start - 24; at += 8 + apk.readUInt32LE(at)) {
    if (![0x7109871a, 0xf05368c0, 0x1b93ad61].includes(apk.readUInt32LE(at + 8))) continue;
    const [signers] = parts(apk.subarray(at + 12, at + 8 + apk.readUInt32LE(at)));
    for (const signer of parts(signers)) {
      const [signed] = parts(signer);
      const [, list] = parts(signed);
      const [certificate] = parts(list);
      found.push(sha256(certificate).toUpperCase().match(/../g).join(":"));
    }
  }
  return found;
}

/** What `kybern.json` says about `apk`, or why it can't be offered on `track`. */
export function appFile(apk, track) {
  const { tag, channel } = TRACKS[track];
  const all = elements(unzip(apk, "AndroidManifest.xml"));
  const app = all.find((element) => element.tag === "manifest").attributes;
  if (app.package !== PACKAGE) throw new Error(`This is ${app.package}, not ${PACKAGE}.`);
  const signers = certificates(apk);
  if (!signers.length || signers.some((signer) => signer !== CERTIFICATE)) throw new Error(`This APK isn't signed with Kybern's certificate, so phones would refuse it. It has: ${signers.join(", ") || "no signature"}.`);
  const headers = all.find((element) => element.attributes.name === "expo.modules.updates.UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY")?.attributes.value;
  const built = JSON.parse(headers ?? "{}")["expo-channel-name"];
  if (built !== channel) throw new Error(`This APK was built for the channel ${built ?? "(none)"}; ${track} is ${channel}.`);
  return {
    version: app.versionName,
    version_code: app.versionCode,
    url: `https://github.com/Tresnanda/kybern/releases/download/${tag}/kybern.apk`,
    sha256: sha256(apk),
    size: apk.length,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [track, path] = process.argv.slice(2);
  if (!Object.hasOwn(TRACKS, track ?? "") || !path) {
    console.error("Usage: node scripts/app-file.mjs <stable|dev> <path to the APK>");
    process.exit(2);
  }
  try {
    const file = appFile(readFileSync(path), track);
    const folder = join("dist", TRACKS[track].tag);
    mkdirSync(folder, { recursive: true });
    copyFileSync(path, join(folder, "kybern.apk"));
    writeFileSync(join(folder, "kybern.apk.sha256"), `${file.sha256}  kybern.apk\n`);
    writeFileSync(join(folder, "kybern.json"), `${JSON.stringify(file, null, 2)}\n`);
    console.log(`${folder}: Kybern ${file.version}, version code ${file.version_code}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
