// Archive → Undo keeps a thread's place in the lists. Pure, no app imports, so
// tests/thread-list.test.mjs covers it.

/**
 * Undo keeps a thread's place. The daemon stamps `updated_at` when it
 * unarchives, which would lift the thread to the top of every list; until the
 * thread changes again, the lists sort it by the time it had before archiving.
 * `stamp` is the unarchive's own `updated_at`, the first one seen after Undo;
 * any later change (a turn, a rename) ends the override.
 */
export type Place = { before: string; undone?: boolean; stamp?: string };
export const places = new Map<string, Place>();

/** The threads as the lists should sort them: restored ones at their old time. Same array when nothing applies. */
export function keepRestoredPlaces<T extends { id: string; status: string; updated_at: string }>(threads: readonly T[]): readonly T[] {
  if (!places.size) return threads;
  let changed = false;
  const out = threads.map((thread) => {
    const place = places.get(thread.id);
    if (!place?.undone || thread.status === "archived") return thread;
    if (place.stamp === undefined) {
      if (thread.updated_at === place.before) return thread;
      place.stamp = thread.updated_at;
    } else if (thread.updated_at !== place.stamp) {
      places.delete(thread.id);
      return thread;
    }
    changed = true;
    return { ...thread, updated_at: place.before };
  });
  return changed ? out : threads;
}
