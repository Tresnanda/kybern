// The link in a machine's QR code. Everything in it is behind `#`, which browsers don't send. It is read strictly: a
// link decides which service this device signs in at and which key it trusts.
import { fromBase64Url, fromUtf8, keyFromBase64, toBase64Url, utf8 } from "./bytes.ts";

const ID = /^[A-Za-z0-9._:-]{1,80}$/;
/** What the service and the daemon make their one-time secrets from. */
const SECRET = /^[A-Za-z0-9._~+/=-]{8,512}$/;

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

/** The page a link of this service leads to. */
const page = (service: string) => `${service}/c`;

export function parseConnectLink(value: string): ConnectLink | null {
  const text = value.trim();
  const at = text.indexOf("#");
  if (text.length > 4096 || at < 0) return null;
  const bytes = fromBase64Url(text.slice(at + 1));
  if (!bytes) return null;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(fromUtf8(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || data.v !== 1) return null;
  const service = serviceBase(data.s);
  const { i, x, m, n, k } = data;
  // The link's own address names the service, as the daemon writes it. Any web page can open a link to our page in the app,
  // and must not get to choose another service with it.
  if (!service || text.slice(0, at) !== page(service) || !isConnectId(m) || !keyFromBase64(k)) return null;
  if (typeof i !== "string" || !SECRET.test(i) || typeof x !== "string" || !SECRET.test(x)) return null;
  // eslint-disable-next-line no-control-regex
  if (typeof n !== "string" || !n.trim() || n.length > 200 || /[\u0000-\u001f\u007f]/.test(n)) return null;
  return { service, invite: i, secret: x, machineId: m, name: n.trim(), signingKey: k as string };
}

/** The link `connect.invite` answers with. The phone never makes one; the tests do. */
export function connectLink(link: ConnectLink): string {
  const data = { v: 1, s: link.service, i: link.invite, x: link.secret, m: link.machineId, n: link.name, k: link.signingKey };
  return `${page(link.service)}#${toBase64Url(utf8(JSON.stringify(data)))}`;
}
