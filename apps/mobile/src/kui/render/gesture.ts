// Horizontal drags inside the transcript. One finger owns the drag from touch to lift: a second finger never moves the
// value (gesture-handler itself follows the last finger down on Android and the middle of all of them on iOS). A drag
// starts after 6 points sideways and gives way after 10 up or down, so a scroll that starts on a control stays a
// scroll; once it has started, the transcript's scroll and the back swipe are cancelled for that touch.
import { useCallback, useMemo, useRef } from "react";
import { Gesture } from "react-native-gesture-handler";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { runOnUISync, scheduleOnRN } from "react-native-worklets";

export const SLIDE = 6;
export const YIELD = 10;

export interface Finger {
  /** The touch that owns the drag; −1 when none, −2 once it lifted while others stay down. */
  id: SharedValue<number>;
  x: SharedValue<number>;
  /** The drag has started. */
  on: SharedValue<boolean>;
}

export function useFinger(): Finger {
  const id = useSharedValue(-1);
  const x = useSharedValue(0);
  const on = useSharedValue(false);
  return useMemo(() => ({ id, x, on }), [id, x, on]);
}

/** A pan that reports its own finger's x in the view, on the UI thread, once it is active. Each pan needs a `Finger` of its own. */
export function fingerPan(finger: Finger, on: { down?: (x: number) => void; start: (x: number) => void; move: (x: number) => void; end: () => void; settle?: (dragged: boolean) => void }, hold?: number): ReturnType<typeof Gesture.Pan> {
  const active = { id: finger.id, x: finger.x, on: finger.on };
  const { down, start, move, end, settle } = on;
  const pan = Gesture.Pan()
    .onTouchesDown((event) => {
      "worklet";
      if (active.id.get() !== -1) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      active.id.set(touch.id);
      active.x.set(touch.x);
      down?.(touch.x);
    })
    .onTouchesMove((event) => {
      "worklet";
      for (const touch of event.changedTouches) if (touch.id === active.id.get()) active.x.set(touch.x);
    })
    .onTouchesUp((event) => {
      "worklet";
      for (const touch of event.changedTouches) if (touch.id === active.id.get()) active.id.set(-2);
    })
    .onStart(() => {
      "worklet";
      active.on.set(true);
      start(active.x.get());
    })
    .onUpdate(() => {
      "worklet";
      if (active.id.get() >= 0) move(active.x.get());
    })
    .onEnd(() => {
      "worklet";
      end();
    })
    .onFinalize(() => {
      "worklet";
      const dragged = active.on.get();
      active.id.set(-1);
      active.on.set(false);
      settle?.(dragged);
    });
  // Touch and hold also starts it, for a slow finger that never slides.
  return hold ? pan.activateAfterLongPress(hold) : pan.activeOffsetX([-SLIDE, SLIDE]).failOffsetY([-YIELD, YIELD]);
}

/**
 * Hands the steps of a drag to React, newest first and one at a time: while one waits its turn the next only replaces it.
 * A busy app (a reply streaming in) then skips steps and never works through old ones, so the value a control shows is
 * the one under the finger.
 */
export function useLatest(handle: (step: number) => void): (step: number) => void {
  const step = useSharedValue(0);
  const waiting = useSharedValue(false);
  const live = useRef(handle);
  live.current = handle;
  const take = useCallback(() => {
    live.current(
      runOnUISync(() => {
        "worklet";
        waiting.set(false);
        return step.get();
      }),
    );
  }, [step, waiting]);
  return useCallback(
    (next: number) => {
      "worklet";
      step.set(next);
      if (waiting.get()) return;
      waiting.set(true);
      scheduleOnRN(take);
    },
    [step, waiting, take],
  );
}
