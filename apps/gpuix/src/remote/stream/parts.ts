// A large message of the page, such as the last picture or a long text that was copied there, comes in pieces (`piecesOf` in
// `page.html`): the web view's host drops what is over 64 KB.
export interface Part { number: number; of: number; text: string }

/** Takes one piece after the other, and gives the message with the last one. The host also drops what comes while its queue is full,
 *  and a message that lost a piece is none. */
export function joinParts(): (part: Part) => Record<string, unknown> | null {
  let pieces: string[] = []
  return ({ number, of, text }) => {
    if (!number) pieces = []
    if (number !== pieces.length) return null
    pieces.push(text)
    return pieces.length === of ? (JSON.parse(pieces.join('')) as Record<string, unknown>) : null
  }
}
