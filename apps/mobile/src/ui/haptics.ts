// One place for haptics, so every moment uses the same call (design-system.md §Haptics).
// Haptics are never the only feedback: each one pairs with a visual change in the
// same frame. Expo Haptics is silent on most Android hardware and when the user
// turned system haptics off; callers never depend on it.
import * as Haptics from "expo-haptics";

const safe = (work: () => Promise<void>) => {
  void work().catch(() => {});
};

export const haptics = {
  /** A value commits: status, priority, criteria toggle, segmented step. */
  select: () => safe(() => Haptics.selectionAsync()),
  /** A swipe crosses its commit threshold, a sheet detent catches. */
  threshold: () => safe(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),
  /** A delete or archive commits. */
  commit: () => safe(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),
  /** A task started, a follow-up sent. */
  success: () => safe(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),
  /** An action failed and the screen says why. */
  error: () => safe(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
  /** A long-press menu opens (the September rows' selection tick). Chip switches and scrolling get none. */
  menu: () => safe(() => Haptics.selectionAsync()),
};
