// The link in a machine's QR code. Everything in it is behind `#`, which browsers don't send. It is read strictly: a
// link decides which service this device signs in at and which key it trusts.
import { fromBase64, fromBase64Url, fromUtf8, toBase64, toBase64Url, utf8 } from "./bytes.ts";

const ID = /^[A-Za-z0-9._:-]{1,80}$/;
/** What the service and the daemon make their one-time secrets from. */
const SECRET = /^[A-Za-z0-9._~-]{8,512}$/;

export const isConnectId = (value: unknown): value is string => typeof value === "string" && ID.test(value) && !/^\.{1,2}$/.test(value);

export interface ConnectLink {
  /** The service's base address, without a trailing slash. */
  service: string;
  /** The service's: it lets this device join the account, once. */
  invite: string;
  /** The machine's: it lets this device in without waiting for approval. Only ever sent inside the channel. */
  secret: string;
  machineId: string;
  name: string;
  /** The machine's Ed25519 key, standard base64. */
  signingKey: string;
}

/** An address a service may have: https, or plain http on this computer for tests. */
export function serviceBase(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300) return undefined;
  const match = /^(https?):\/\/([A-Za-z0-9.-]+|\[[0-9a-f:]+\])(:\d{1,5})?((?:\/[A-Za-z0-9._~-]+)*)\/?$/.exec(value);
  if (!match) return undefined;
  const [, scheme, host, port = "", path = ""] = match;
  if (/(^|\/)\.{1,2}(\/|$)/.test(path)) return undefined;
  if (scheme === "http" && host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") return undefined;
  return `${scheme}://${host!.toLowerCase()}${port}${path}`;
}

/** The page a link of this service leads to, and the version of what follows. */
const start = (service: string) => `${service}/c#1,`;

export function parseConnectLink(value: string): ConnectLink | null {
  const text = value.trim();
  const at = text.indexOf("/c#1,");
  if (text.length > 2048 || at < 0) return null;
  // The link's own address names the service, and nothing else does: any web page can open a link to our page in the app,
  // and must not get to choose another service with it.
  const service = serviceBase(text.slice(0, at));
  const [invite, secret, machineId, key, named, ...more] = text.slice(at + 5).split(",");
  if (!service || !text.startsWith(start(service)) || more.length) return null;
  if (!SECRET.test(invite ?? "") || !SECRET.test(secret ?? "") || !isConnectId(machineId)) return null;
  const keyBytes = fromBase64Url(key ?? "");
  const nameBytes = fromBase64Url(named ?? "");
  if (keyBytes?.length !== 32 || !nameBytes) return null;
  let name: string;
  try {
    name = fromUtf8(nameBytes);
  } catch {
    return null;
  }
  // eslint-disable-next-line no-control-regex
  if (!name.trim() || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return { service, invite: invite!, secret: secret!, machineId, name: name.trim(), signingKey: toBase64(keyBytes) };
}

/** Where the browser leaves for the app at the end of this phone's sign-in: `<service>/c/back?login=…&code=…`. */
export function parseReturnLink(value: string): { service: string; login: string; code: string } | null {
  const text = value.trim();
  const match = text.length <= 4096 && /^([^?#]*)\/c\/back\?login=([\w-]{1,600})&code=([\w.-]{1,2048})$/.exec(text);
  const service = match ? serviceBase(match[1]) : undefined;
  return match && service ? { service, login: match[2]!, code: match[3]! } : null;
}

/** The link `connect.invite` answers with. The phone never makes one; the tests do. */
export function connectLink(link: ConnectLink): string {
  const key = toBase64Url(fromBase64(link.signingKey) ?? new Uint8Array());
  return start(link.service) + [link.invite, link.secret, link.machineId, key, toBase64Url(utf8(link.name))].join(",");
}
