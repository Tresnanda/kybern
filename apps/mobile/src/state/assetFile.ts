// A picture or file of a machine, loaded into the phone's cache and named by its local address. It is the one way that
// works on every route: over an address the system downloads it, over Kybern Connect it comes through the channel piece
// by piece and is written as it arrives.
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { connectCode } from "../../../../packages/kybern-client/src/connect/errors";
import { isConnectUrl, parseConnectUrl } from "../../../../packages/kybern-client/src/connect/route";
import type { ConnectResponse } from "../../../../packages/kybern-client/src/connect/http";
import { phoneConnect } from "./runtime";

/** What `machineRequests` builds for a path on a machine. */
export interface FileSource {
  uri: string;
  headers: Record<string, string>;
}

const MAX_FILES = 200;
/** Downloads by address, kept for the session; a failed one is forgotten so the next attempt fetches again. */
const downloads = new Map<string, Promise<string>>();
let parts = 0;

function fileName(uri: string): string {
  // FNV-1a over the URL: stable, and the same image is fetched once.
  let hash = 0x811c9dc5;
  for (let i = 0; i < uri.length; i++) hash = Math.imul(hash ^ uri.charCodeAt(i), 0x01000193) >>> 0;
  return `${hash.toString(16)}-${uri.length}`;
}

/** The `file://` address of what `source` names, downloaded once per session. */
export function loadToFile(source: FileSource): Promise<string> {
  const known = downloads.get(source.uri);
  if (known) return known;
  const pending = (async () => {
    const dir = new Directory(Paths.cache, "kybern-images");
    dir.create({ idempotent: true, intermediates: true });
    const target = new File(dir, fileName(source.uri));
    if (isConnectUrl(source.uri)) return writeFromChannel(source, dir, target);
    return (await File.downloadFileAsync(source.uri, target, { headers: source.headers, idempotent: true })).uri;
  })();
  downloads.set(source.uri, pending);
  if (downloads.size > MAX_FILES) downloads.delete(downloads.keys().next().value!);
  pending.catch(() => downloads.delete(source.uri));
  return pending;
}

/** How long a picture waits for its machine's channel: a return to the app dials it again. */
const CHANNEL_WAIT_MS = 15_000;
/** The request, made again once the channel is back when there was none just now. */
async function fetchFromMachine(source: FileSource): Promise<Response> {
  const connect = phoneConnect();
  try {
    return await connect.fetch(source.uri, { headers: source.headers });
  } catch (error) {
    const code = connectCode(error);
    if (code !== "offline" && code !== "channel_closed") throw error;
    const machineId = parseConnectUrl(source.uri)?.machineId;
    await new Promise<void>((resolve, reject) => {
      const off = connect.onChange((change) => change.kind === "open" && change.machineId === machineId && done(resolve));
      const timer = setTimeout(() => done(() => reject(error)), CHANNEL_WAIT_MS);
      const done = (settle: () => void) => {
        off();
        clearTimeout(timer);
        settle();
      };
    });
    return connect.fetch(source.uri, { headers: source.headers });
  }
}

async function writeFromChannel(source: FileSource, dir: Directory, target: File): Promise<string> {
  const response = (await fetchFromMachine(source)) as unknown as ConnectResponse;
  if (!response.ok) {
    for await (const _ of response.chunks()) break;
    throw new Error(`The machine answered ${response.status}`);
  }
  // Written beside its place and moved there whole, so a cut-off picture is never shown.
  const part = new File(dir, `${target.name}.${++parts}.part`);
  part.create({ overwrite: true });
  try {
    const handle = part.open(FileMode.WriteOnly);
    try {
      for await (const piece of response.chunks()) await handle.writeBytes(piece);
    } finally {
      handle.close();
    }
    if (target.exists) target.delete();
    await part.move(target);
    return target.uri;
  } catch (error) {
    if (part.exists) part.delete();
    throw error;
  }
}
