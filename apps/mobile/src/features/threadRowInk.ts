// How strongly a thread row is drawn. Dimming says one thing only: the thread's machine is offline (its row is the
// last known copy). A slim row, Recent's tail after the first eight, is just older: its slimmer layout says so, so
// its title, agent mark and time keep full ink like any other row. A slim row has no meta line, so an offline one
// says "Offline" where its time would be.

/** The opacity of a row whose machine is offline. */
export const OFFLINE_ROW_OPACITY = 0.55;

export interface RowInk {
  /** The whole row's opacity: below 1 only while its machine is offline. */
  opacity: number;
  /** The agent mark's own opacity. */
  markOpacity: number;
  /** The title's tone: always the row title's ink. */
  titleTone: undefined;
  /** "Offline" in the trailing slot (a slim row, which has no meta line to say it). */
  offlineTrailing: boolean;
}

export function rowInk(row: { slim: boolean; offline: boolean }): RowInk {
  return {
    opacity: row.offline ? OFFLINE_ROW_OPACITY : 1,
    markOpacity: 1,
    titleTone: undefined,
    offlineTrailing: row.offline && row.slim,
  };
}
