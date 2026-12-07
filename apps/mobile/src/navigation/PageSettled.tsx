// `usePageSettled()`: false while an Android push slides the page in, true
// once it has landed. Pages draw a light first frame (chrome and the first
// screenful from cache) and start the rest when this turns true. It comes from
// the transition library's own motion values, not a timer, so a slow frame
// never cuts the slide short and a fast one never waits.
//
// True everywhere else: iOS (native push), sheets, the first route, Reduce
// Motion's fade once it lands, and any page outside `AndroidStack`.
import { createContext, type ReactNode, useContext, useState } from "react";
import { useAnimatedReaction } from "react-native-reanimated";
import { useMotionStore } from "react-native-screen-transitions";
import { scheduleOnRN } from "react-native-worklets";
import { nextSettled } from "./pageSettle";

const PageSettledContext = createContext(true);

export function usePageSettled(): boolean {
  return useContext(PageSettledContext);
}

/**
 * Provides the signal for one push page. Must render inside the library's
 * per-screen motion provider (`androidPushLayout` does). Only this provider
 * re-renders when the page lands: `children` keeps its identity, so the page
 * itself re-renders only where it reads `usePageSettled()`.
 */
export function PageSettledProvider({ children }: { children: ReactNode }) {
  const motion = useMotionStore((store) => store.state);
  const progress = motion.animationProgress;
  const closing = motion.closing;
  const [settled, setSettled] = useState(false);
  useAnimatedReaction(
    () => nextSettled(false, { progress: progress.get(), closing: closing.get() }),
    (landed, before) => {
      if (landed && !before) scheduleOnRN(setSettled, true);
    },
  );
  return <PageSettledContext.Provider value={settled}>{children}</PageSettledContext.Provider>;
}
