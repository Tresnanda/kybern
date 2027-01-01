/**
 * The headers of a `POST /assets` upload. A header carries ASCII only, and a Mac names its screenshots with a narrow
 * no-break space ("3.44 PM.png"), so the exact name goes percent-encoded; the plain one is what a daemon that doesn't
 * know the encoded header shows.
 */
export function uploadHeaders(name: string, mediaType: string): Record<string, string> {
  const plain = name.normalize("NFKD").replace(/\p{Mark}/gu, "").replace(/[^\x20-\x7e]/g, "_").trim();
  return {
    "content-type": mediaType,
    "x-kybern-filename": plain || "attachment",
    // Half of a surrogate pair can't be encoded.
    "x-kybern-filename-encoded": encodeURIComponent(name.replace(/\p{Surrogate}/gu, "_")),
  };
}
