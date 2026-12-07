// How the thread's list follows a message the composer just sent (round 15).
//
// The outgoing bubble joins the list before the list knows its height: LegendList
// places it at its estimate (the average user row, often far taller than a
// one-line prompt). Scrolling to the end at that moment sent the transcript up
// by the estimate, and the real height pulled it back down a frame later: the
// "teleport up, then back" on every send. So while a send settles the list
// does not chase the end at all:
//
// - no maintain-at-end and no instant scrolls until the list has measured the
//   new row;
// - on Android, when the keyboard was up, also until it has closed: the list's
//   viewport grows by the keyboard's height and the scroll view clamps its
//   offset, which uncovers the new bubble and settles the transcript down onto
//   it, one continuous motion with nothing to undo (iOS keeps the offset, so
//   there the list's own follow tracks the keyboard);
// - then one animated scroll to the end, which is a no-op when the keyboard
//   already did the work, a short push when it did not, and the one smooth
//   scroll that takes a reader who had scrolled up to their message.

export type SendHold = {
  /** The send's id in the send transition. */
  id: number;
  /** The outgoing row's list key, the same one its settled row keeps. */
  key: string;
  /** The list has measured that row. */
  sized: boolean;
  /** The keyboard was up at send and has not finished closing. */
  keyboardClosing: boolean;
};

export type SendHoldEvent =
  | { type: "sized"; key: string }
  | { type: "keyboard-hidden" };

/** A hold that never releases (a missed keyboard or size event) gives the list back after this. */
export const SEND_HOLD_LIMIT_MS = 900;

export function startSendHold(id: number, key: string, keyboardUp: boolean): SendHold {
  return { id, key, sized: false, keyboardClosing: keyboardUp };
}

export function stepSendHold(hold: SendHold, event: SendHoldEvent): SendHold {
  if (event.type === "sized") return event.key === hold.key && !hold.sized ? { ...hold, sized: true } : hold;
  return hold.keyboardClosing ? { ...hold, keyboardClosing: false } : hold;
}

/** The row has its real height and nothing else is still moving the list: scroll to the end once, animated. */
export const sendHoldDone = (hold: SendHold): boolean => hold.sized && !hold.keyboardClosing;

/** The list keeps itself at the end only while the reader follows and no send is settling. */
export const listFollows = (following: boolean, holding: boolean): boolean => following && !holding;

/**
 * Whether a new last row, or a turn's end, re-pins a following reader with an
 * instant scroll to the end. Only on iOS, where a turn folding its work can
 * strand the list's native anchor at the top.
 *
 * On Android the list already keeps a following reader at the end
 * (`maintainScrollAtEnd` on data and size changes, which waits for rows to be
 * measured). An instant `scrollToEnd` there lands on LegendList's estimate for
 * the rows that just arrived (170 pt each, a one-line reply is ~40): the
 * thread jumped far up right after a send landed, then fell back as the reply
 * measured.
 */
export const jumpsToNewRows = (platform: string): boolean => platform === "ios";

/**
 * Whether the end of the list keeps the "Working on it" slot (round 17). The indicator used to mount as the turn
 * started (the thread turning `running` a moment after the bubble landed) and unmount when it ended: the list grew
 * by its height under the landing bubble, pushing it up, and shrank again as the reply took over, pulling it down.
 * Now the slot joins in the very render that adds the outgoing bubble (or the first one that sees a turn running)
 * and stays while the thread is open; the indicator only fades in and out inside it, so the content's height never
 * changes for it.
 */
export function keepsWorkingSlot(kept: boolean, now: { running: boolean; sending: boolean }): boolean {
  return kept || now.running || now.sending;
}
