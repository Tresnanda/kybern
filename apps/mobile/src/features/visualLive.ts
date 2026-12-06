// Which inline visuals are live, and how tall their frames are.
//
// A visual on screen is live: its page runs in a WebView in place. At most MAX_LIVE are live at
// once (the transcript speed rule; desktop's `visualDocs.ts` uses the same bound), the ones with
// the most of themselves on screen, plus one the reader pinned with "Open to choose". The rest
// show their picture. A visual waits SETTLE_MS on screen before it goes live, so a fling past a
// thread of visuals opens none of them; leaving the screen drops it at once.
//
// Sizing follows T3 Code's inline HTML render (`htmlRenderFrameHeight`): the frame fits the page,
// up to INLINE_MAX_HEIGHT; a taller page scrolls inside its frame.

export const MAX_LIVE = 4;
/** A live visual keeps its place against a newcomer showing about as much of itself. */
export const KEEP = 48;
export const SETTLE_MS = 180;
export const INLINE_MIN_HEIGHT = 80;
/** T3 Code's `HTML_RENDER_MAX_HEIGHT`. */
export const INLINE_MAX_HEIGHT = 2000;

export type LiveClaim = { visible: number; live: boolean; pinned: boolean };

/** The visuals to keep live: pinned first, then the most visible, live ones favoured by KEEP. */
export function chooseLive(claims: ReadonlyMap<string, LiveClaim>, cap: number = MAX_LIVE): Set<string> {
  const score = (claim: LiveClaim) => (claim.pinned ? 1e9 : 0) + claim.visible + (claim.live ? KEEP : 0);
  return new Set(
    [...claims]
      .filter(([, claim]) => claim.visible > 0 || claim.pinned)
      .sort((a, b) => score(b[1]) - score(a[1]))
      .slice(0, Math.max(0, cap))
      .map(([id]) => id),
  );
}

/** The frame for a page `content` points tall: its height and whether the page scrolls inside it. */
export function inlineFrame(content: number, cap: number = INLINE_MAX_HEIGHT): { height: number; scrolls: boolean } {
  const height = Math.ceil(content);
  return { height: Math.max(INLINE_MIN_HEIGHT, Math.min(cap, height)), scrolls: height > cap };
}

type Slot = LiveClaim & { want: boolean; timer: ReturnType<typeof setTimeout> | null; set: (live: boolean) => void };
const slots = new Map<string, Slot>();
let deciding = false;

function apply(slot: Slot, live: boolean) {
  if (live === slot.live) return;
  slot.live = live;
  slot.set(live);
}

function decide() {
  deciding = false;
  const chosen = chooseLive(slots);
  for (const [id, slot] of slots) {
    const want = chosen.has(id);
    if (want === slot.want) continue;
    slot.want = want;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    if (!want) apply(slot, false);
    else if (slot.pinned) apply(slot, true);
    else
      slot.timer = setTimeout(() => {
        slot.timer = null;
        if (slot.want) apply(slot, true);
      }, SETTLE_MS);
  }
}
const schedule = () => {
  if (deciding) return;
  deciding = true;
  queueMicrotask(decide);
};

/**
 * A visual's claim to be live. `update` takes how many of its points are on screen (0 when off
 * screen or its screen is not in front) and only reschedules when that moved by a point; `set`
 * hears the decision, so a scroll frame costs a comparison, not a render.
 */
export function liveSlot(id: string, set: (live: boolean) => void) {
  const slot: Slot = { visible: 0, live: false, pinned: false, want: false, timer: null, set };
  slots.set(id, slot);
  return {
    update(visible: number) {
      if (Math.abs(slot.visible - visible) < 1) return;
      slot.visible = visible;
      // A pin lasts while the visual is on screen.
      if (visible === 0) slot.pinned = false;
      schedule();
    },
    pin(pinned: boolean) {
      if (slot.pinned === pinned) return;
      slot.pinned = pinned;
      schedule();
    },
    release() {
      if (slot.timer) clearTimeout(slot.timer);
      if (slots.get(id) === slot) {
        slots.delete(id);
        schedule();
      }
    },
  };
}

/** Visuals live now (tests and diagnostics). */
export const liveCount = () => [...slots.values()].filter((slot) => slot.live).length;
