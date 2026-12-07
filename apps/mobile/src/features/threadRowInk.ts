// How strongly a thread row is drawn. Dimming says one thing only: the thread's machine is offline (its row is the
// last known copy, and its meta line says "Offline"). Every other row keeps full ink: title, agent mark, preview.

/** The opacity of a row whose machine is offline. */
export const OFFLINE_ROW_OPACITY = 0.55;

export interface RowInk {
  /** The whole row's opacity: below 1 only while its machine is offline. */
  opacity: number;
  /** The agent mark's own opacity. */
  markOpacity: number;
  /** The title's tone: always the row title's ink. */
  titleTone: undefined;
}

export function rowInk(row: { offline: boolean }): RowInk {
  return { opacity: row.offline ? OFFLINE_ROW_OPACITY : 1, markOpacity: 1, titleTone: undefined };
}
