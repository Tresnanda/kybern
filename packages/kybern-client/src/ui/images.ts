// Kybern UI: which `Image` sources load by themselves. A URL computed at run time can carry what the block knows to the
// server that answers it, so only a URL written in the block's source loads on its own; any other waits for a tap.

export type UiImageAccess =
  | { kind: "load" }
  /** A quiet row names the host and loads on tap. */
  | { kind: "ask"; host: string }
  /** Not a picture a block may show (another scheme, a malformed URL). */
  | { kind: "refused" };

/** What may follow a whole URL inside JavaScript or markup: the quote or bracket that ends it, or space. */
const ENDS_URL = /[\s"'`<>\\]/;

function writtenIn(source: string, url: string): boolean {
  for (let at = source.indexOf(url); at >= 0; at = source.indexOf(url, at + 1)) {
    const before = source[at - 1], after = source[at + url.length];
    // `https://a.b/` in front of `${secret}` is a prefix, not a URL the agent wrote.
    if ((before === undefined || ENDS_URL.test(before)) && (after === undefined || ENDS_URL.test(after))) return true;
  }
  return false;
}

/** How a block's `Image` may load `src`. `source` is the block's own text (the fence's body). */
export function uiImageAccess(src: string, source: string): UiImageAccess {
  const text = src.trim();
  if (!text || /^[\\/]{2}/.test(text)) return { kind: "refused" };
  // A Windows drive path is a file, not a `d:` scheme.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text) || /^[a-z]:[\\/]/i.test(text)) return { kind: "load" };
  if (!/^https:\/\//i.test(text)) return { kind: "refused" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { kind: "refused" };
  }
  if (!url.hostname || url.username || url.password) return { kind: "refused" };
  const literal = writtenIn(source, text) || (text.includes("&") && writtenIn(source, text.replace(/&/g, "&amp;")));
  return literal ? { kind: "load" } : { kind: "ask", host: url.host };
}
