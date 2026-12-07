// How a machine's connection reads while it comes back. Phones suspend the app in the background and their
// sockets die with it, so a trip to the camera or another app nearly always returns to a dropped connection that
// reconnects within a second or two. Saying "offline" in that moment is wrong; the machine was never away.
//
// Each machine (the computer the phone is at, and every other machine of the network) moves through:
//   live          → its connection answers
//   settling      → it dropped or the app just came back, for `graceMs`: nothing is shown, the last lists stay
//   reconnecting  → still not back after the grace: a quiet "Reconnecting…" line, the last lists stay
//   offline       → not back within `windowMs` (the reconnect attempt failed), or it can never come back on its own
//                   (revoked, paused, unpaired): the offline problem
// Pure apart from the clock, so the tests drive it with a fake one.

export type ReachPhase = "live" | "settling" | "reconnecting" | "offline";

/** Nothing is shown for this long after a drop or a return to the foreground. */
export const RECONNECT_GRACE_MS = 4_000;
/** The reconnect attempt has this long (the client's own open timeout) before the machine reads as offline. */
export const RECONNECT_WINDOW_MS = 15_000;

export interface ReachInput {
  /** The connection answers now. */
  live: boolean;
  /** It cannot come back without the person (credential refused, paused, unpaired): no grace. */
  final?: boolean;
}

export interface ReconnectGrace {
  /** The app came back to the foreground: every machine that is not live gets a fresh grace. */
  resumed(): void;
  /** Record what a machine's connection is now; returns its phase. Call on every status change. */
  observe(key: string, input: ReachInput): ReachPhase;
  /** The phase from the last observation, at the current time. */
  phase(key: string): ReachPhase;
  /** The last list stays: settling and reconnecting machines read as live in lists. */
  holding(key: string): boolean;
  /** When the next phase change happens without a new observation, if any. */
  nextChange(): number | undefined;
  forget(key: string): void;
}

interface Entry {
  live: boolean;
  final: boolean;
  /** Start of the current absence's grace: the drop, a return to the foreground, or the first observation. */
  since: number;
}

export function createReconnectGrace(options: {
  now?: () => number;
  graceMs?: number;
  windowMs?: number;
} = {}): ReconnectGrace {
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? RECONNECT_GRACE_MS;
  const windowMs = Math.max(options.windowMs ?? RECONNECT_WINDOW_MS, graceMs);
  const entries = new Map<string, Entry>();
  // Before the first observation, a machine is coming up: the app's own start counts as a return.
  let resumedAt = now();

  const phaseOf = (entry: Entry | undefined, at: number): ReachPhase => {
    if (!entry) return "settling";
    if (entry.live) return "live";
    if (entry.final) return "offline";
    const away = at - entry.since;
    if (away < graceMs) return "settling";
    if (away < windowMs) return "reconnecting";
    return "offline";
  };

  return {
    resumed() {
      resumedAt = now();
      for (const entry of entries.values()) if (!entry.live) entry.since = resumedAt;
    },
    observe(key, input) {
      const at = now();
      const old = entries.get(key);
      const final = !input.live && !!input.final;
      if (!old) entries.set(key, { live: input.live, final, since: input.live ? at : resumedAt });
      else {
        if (old.live && !input.live) old.since = at;
        old.live = input.live;
        old.final = final;
      }
      return phaseOf(entries.get(key), at);
    },
    phase(key) {
      return phaseOf(entries.get(key), now());
    },
    holding(key) {
      const phase = phaseOf(entries.get(key), now());
      return phase === "settling" || phase === "reconnecting";
    },
    nextChange() {
      const at = now();
      let next: number | undefined;
      for (const entry of entries.values()) {
        if (entry.live || entry.final) continue;
        for (const edge of [entry.since + graceMs, entry.since + windowMs])
          if (edge > at && (next === undefined || edge < next)) next = edge;
      }
      return next;
    },
    forget(key) {
      entries.delete(key);
    },
  };
}
