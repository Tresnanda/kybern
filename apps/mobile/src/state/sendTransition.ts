import type { UserMessage } from "./protocol";
import type { TurnRow } from "./turnRows";

export type SendReceipt = { threadId: string; messageId?: string };
export type SendRect = { x: number; y: number; width: number; height: number };
export type SendSource = { rect: SendRect; uri?: string };
export type SendFlight = {
  id: number;
  receipt: SendReceipt;
  message: UserMessage;
  sources: Record<string, SendSource>;
};

export const DRAFT_SEND_THREAD = "pending-new-thread";

/** A flight whose destination never settles (queued, unmounted, offscreen) gives the row back after this. */
export const SEND_FLIGHT_LIMIT_MS = 1600;
/** A send from Home also waits for the new thread to be created and its page to show. */
export const SEND_HAND_OFF_LIMIT_MS = 3000;

/**
 * A send from Home flies onto Home's stand-in bubble while the thread is
 * created, and Home opens the thread under the flight. The overlay stays until
 * the thread's own bubble has taken over and its list is showing, so the
 * message never blinks out between the two pages and exactly one bubble shows.
 */
export function awaitingHandOff(flight: {
  handOff?: boolean;
  arrived?: boolean;
  destination?: { provisional?: boolean };
}): boolean {
  return !!flight.handOff && (!flight.arrived || !flight.destination || !!flight.destination.provisional);
}
export type OutgoingSend = {
  id: number;
  key: string;
  threadId: string;
  sourceThreadId: string;
  afterSeq: number;
  at: string;
  message: UserMessage;
  sources: Record<string, SendSource>;
  receipt?: SendReceipt;
  received?: boolean;
};

export function outgoingBlock(send: OutgoingSend) {
  return {
    kind: "user" as const,
    id: send.key,
    turnId: send.key,
    seq: send.afterSeq + 1,
    at: send.at,
    message: send.message,
  };
}

/**
 * One sent part and the daemon's copy of it. The daemon resolves an uploaded
 * image in place before it stores the message: as inline `image` data, or a
 * large one out of line as a `media` part (#298). Anything else must be equal.
 */
export function sameSentPart(sent: UserMessage["parts"][number], received: UserMessage["parts"][number]): boolean {
  if (sent.type === "attachment" && sent.media_type.startsWith("image/")) {
    if (received.type === "image") return sent.media_type === received.media_type;
    if (received.type === "media") return received.media.mime === sent.media_type;
  }
  return JSON.stringify(sent) === JSON.stringify(received);
}

function samePendingMessage(sent: UserMessage, received: UserMessage) {
  // The daemon's copy can arrive before the receipt. An image sent as an
  // attachment comes back as `media`; missing that showed two bubbles (the
  // daemon's grey, still-loading tile above the flying one) until the receipt
  // removed one and the list jumped.
  return (
    sent.parts.length === received.parts.length &&
    sent.parts.every((part, index) => sameSentPart(part, received.parts[index]!))
  );
}

/** Keep a local row through event/receipt ordering, without changing history.
 * A provisional event match only deduplicates presentation; the receipt alone
 * confirms delivery. If another client sends identical content, its row returns
 * as soon as our authoritative message id is known.
 */
export function createOutgoingProjection() {
  const aliases = new Map<string, string>();
  const aliasedRows = new WeakMap<TurnRow, TurnRow>();
  return (
    rows: TurnRow[],
    outgoing: OutgoingSend | null,
  ): { rows: TurnRow[]; received: boolean } => {
    const candidate = outgoing
      ? rows.find(
          (row) =>
            row.kind === "block" &&
            row.block.kind === "user" &&
            (outgoing.receipt?.messageId
              ? row.block.id === outgoing.receipt.messageId
              : row.block.seq > outgoing.afterSeq &&
                samePendingMessage(outgoing.message, row.block.message)),
        )
      : undefined;
    if (outgoing?.receipt && candidate?.kind === "block")
      aliases.set(candidate.block.id, outgoing.key);
    // Only identities for mounted/history rows need to survive this projection.
    if (aliases.size > 128) {
      const present = new Set(
        rows.flatMap((row) => (row.kind === "block" ? [row.block.id] : [])),
      );
      for (const key of aliases.keys())
        if (!present.has(key)) aliases.delete(key);
    }
    const projected = rows.map((row) => {
      if (outgoing && row === candidate && row.kind === "block")
        return {
          ...row,
          key: outgoing.key,
          block: {
            ...outgoingBlock(outgoing),
            seq: row.block.seq,
            turnId: row.block.turnId,
          },
        };
      const alias =
        row.kind === "block" ? aliases.get(row.block.id) : undefined;
      if (!alias || alias === row.key) return row;
      const cached = aliasedRows.get(row);
      if (cached?.key === alias) return cached;
      const stable = { ...row, key: alias };
      aliasedRows.set(row, stable);
      return stable;
    });
    if (outgoing && !candidate)
      projected.push({
        kind: "block",
        key: outgoing.key,
        block: outgoingBlock(outgoing),
        nested: false,
        thinking: false,
      });
    return { rows: projected, received: !!outgoing?.receipt && !!candidate };
  };
}

export function sendPartKey(
  part: UserMessage["parts"][number],
  index: number,
): string {
  if (part.type === "text") return "text";
  if (part.type === "attachment") return `asset:${part.asset_id}`;
  return `part:${index}`;
}

// Receipt identity prevents an old identical prompt from taking the animation.
// New-thread creation returns only the new thread id; message equality is safe
// there because that conversation did not exist before this send.
export function matchesSend(
  flight: SendFlight,
  threadId: string,
  messageId: string,
  message: UserMessage,
): boolean {
  return (
    flight.receipt.threadId === threadId &&
    (flight.receipt.messageId
      ? flight.receipt.messageId === messageId
      : flight.message.parts.length === message.parts.length &&
        flight.message.parts.every((sent, index) => {
          const received = message.parts[index]!;
          if (sameSentPart(sent, received)) return true;
          // Otherwise the stored part may carry extra fields the sent one lacks.
          const record = received as unknown as Record<string, unknown>;
          return Object.entries(sent).every(
            ([key, value]) => record[key] === value,
          );
        }))
  );
}

export function usableSendRect(rect: SendRect): boolean {
  return (
    Object.values(rect).every(Number.isFinite) &&
    rect.width > 0 &&
    rect.height > 0
  );
}
