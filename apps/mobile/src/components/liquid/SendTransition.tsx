import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react";
import { AppState, Keyboard, StyleSheet, View } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, {
  measure,
  type AnimatedRef,
  interpolate,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  useFrameCallback,
  Easing,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { imageSource, MessagePart } from "../../features/MessagePart";
import type { UserMessage } from "../../state/protocol";
import {
  sendPartKey,
  usableSendRect,
  type SendFlight,
  type SendReceipt,
  type SendRect,
  type SendSource,
  type OutgoingSend,
  awaitingHandOff,
  DRAFT_SEND_THREAD,
  SEND_FLIGHT_LIMIT_MS,
  SEND_HAND_OFF_LIMIT_MS,
} from "../../state/sendTransition";
import { useTheme } from "../../ui/theme";
import {
  RETARGET_REST,
  retargetSettled,
  retargetShown,
  sendEndpointShift,
  sendProgress,
  sendSurfaceOpacity,
  sendTravel,
  stepRetarget,
  type Retarget,
} from "./sendGeometry";

/** How far the departing bubble rises above its path mid-flight (pt). */
const SEND_LIFT = 6;

export function measureSendView(view: View | null): Promise<SendRect | null> {
  return new Promise((resolve) => {
    if (!view) return resolve(null);
    // Native navigation can unmount a source while an RPC is pending.
    const timer = setTimeout(() => resolve(null), 100);
    try {
      view.measureInWindow((x, y, width, height) => {
        clearTimeout(timer);
        const rect = { x, y, width, height };
        resolve(usableSendRect(rect) ? rect : null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

type Destination = {
  bubble: SendRect;
  surface?: SendRect;
  parts: Record<string, SendRect>;
  bubbleRef: AnimatedRef<View>;
  /** Home's stand-in bubble: the thread's own bubble takes over when it lays out. */
  provisional?: boolean;
};
/** The composer view the text left, measured at send and followed per frame as its dock moves. */
export type SendAnchor = { ref: AnimatedRef<View>; rect: SendRect };
type PendingFlight = SendFlight & {
  destination?: Destination;
  dismissKeyboard?: boolean;
  keyboardAtSend?: number;
  anchor?: SendAnchor;
  /** Sent from Home into a new thread: the flight ends on the thread's bubble. */
  handOff?: boolean;
  /** That thread's list is showing. */
  arrived?: boolean;
  /**
   * The thread's list has not placed the new row yet (`state/sendFollow.ts`: measured, keyboard down). The flight
   * stays over the row until it has, so the row's last move happens under it, never after the bubble landed.
   */
  listHeld?: boolean;
};
type MotionContext = {
  flight: PendingFlight | null;
  outgoing: OutgoingSend | null;
  begin: (
    threadId: string | undefined,
    afterSeq: number,
    message: UserMessage,
    sources: Record<string, SendSource>,
    anchor?: SendAnchor,
  ) => number;
  confirm: (id: number, receipt: SendReceipt, message: UserMessage) => void;
  cancel: (id: number) => void;
  received: (id: number) => void;
  start: (
    receipt: SendReceipt,
    message: UserMessage,
    sources: Record<string, SendSource>,
  ) => void;
  land: (id: number, destination: Destination) => void;
  arrive: (threadId: string) => void;
  /** The thread's list is still placing the send's row (true), or has placed it (false). */
  hold: (id: number, held: boolean) => void;
  finish: (id: number) => void;
};
/** How far a flight travels while the thread's list is still placing its row. */
const SEND_HOLD_CAP = 0.9;
const Context = createContext<MotionContext>({
  flight: null,
  outgoing: null,
  begin: () => 0,
  confirm: () => {},
  cancel: () => {},
  received: () => {},
  start: () => {},
  land: () => {},
  arrive: () => {},
  hold: () => {},
  finish: () => {},
});
export const useSendTransition = () => useContext(Context);

export function SendTransitionProvider({ children }: PropsWithChildren) {
  const [flight, setFlight] = useState<PendingFlight | null>(null);
  const [outgoing, setOutgoing] = useState<OutgoingSend | null>(null);
  const root = useRef<View>(null);
  const [origin, setOrigin] = useState({ x: 0, y: 0 });
  const serial = useRef(0);
  const keyboard = useReanimatedKeyboardAnimation();
  const reduced = useReducedMotion();
  const begin = useCallback(
    (
      threadId: string | undefined,
      afterSeq: number,
      message: UserMessage,
      sources: Record<string, SendSource>,
      anchor?: SendAnchor,
    ) => {
      const id = ++serial.current;
      const key = `outgoing-${id}`;
      const targetThread = threadId ?? DRAFT_SEND_THREAD;
      setOutgoing({
        id,
        key,
        threadId: targetThread,
        sourceThreadId: targetThread,
        afterSeq,
        message,
        sources,
        at: new Date().toISOString(),
      });
      if (
        !reduced &&
        Object.keys(sources).length &&
        message.parts.filter((part) => part.type === "text").length <= 1
      )
        setFlight({
          id,
          receipt: { threadId: targetThread, messageId: key },
          message,
          sources,
          dismissKeyboard: true,
          keyboardAtSend: keyboard.height.get(),
          anchor,
          handOff: !threadId,
        });
      else Keyboard.dismiss();
      return id;
    },
    [reduced, keyboard.height],
  );
  const confirm = useCallback(
    (id: number, receipt: SendReceipt, message: UserMessage) => {
      setOutgoing((current) =>
        current?.id === id
          ? { ...current, receipt, message, threadId: receipt.threadId }
          : current,
      );
      // A new thread adopts the already travelling message; never restart it.
      setFlight((current) =>
        current?.id === id
          ? {
              ...current,
              receipt: {
                threadId: receipt.threadId,
                messageId: `outgoing-${id}`,
              },
            }
          : current,
      );
    },
    [],
  );
  const cancel = useCallback((id: number) => {
    setOutgoing((current) => (current?.id === id ? null : current));
    setFlight((current) => (current?.id === id ? null : current));
  }, []);
  const received = useCallback((id: number) => {
    setOutgoing((current) =>
      current?.id === id && !current.received
        ? { ...current, received: true }
        : current,
    );
  }, []);
  useEffect(() => {
    if (outgoing?.received && flight?.id !== outgoing.id) setOutgoing(null);
  }, [outgoing, flight?.id]);
  const finish = useCallback(
    (id: number) =>
      setFlight((current) => (current?.id === id ? null : current)),
    [],
  );
  const start = useCallback(
    (
      receipt: SendReceipt,
      message: UserMessage,
      sources: Record<string, SendSource>,
    ) => {
      if (
        reduced ||
        !Object.keys(sources).length ||
        message.parts.filter((part) => part.type === "text").length > 1
      )
        return;
      setFlight({
        id: ++serial.current,
        receipt,
        message,
        sources,
      });
    },
    [reduced],
  );
  const land = useCallback((id: number, destination: Destination) => {
    setFlight((current) => {
      if (current?.id !== id) return current;
      if (!current.destination) return { ...current, destination };
      // The thread's bubble takes over from Home's. The overlay keeps the
      // geometry it is drawn with and only measures the new bubble from now
      // on, so the hand-off never moves anything by itself.
      if (current.destination.provisional && !destination.provisional)
        return {
          ...current,
          destination: { ...current.destination, bubbleRef: destination.bubbleRef, provisional: false },
        };
      return current;
    });
  }, []);
  const hold = useCallback((id: number, held: boolean) => {
    setFlight((current) => (current?.id === id && !!current.listHeld !== held ? { ...current, listHeld: held } : current));
  }, []);
  const arrive = useCallback((threadId: string) => {
    setFlight((current) =>
      current?.handOff && !current.arrived && current.receipt.threadId === threadId
        ? { ...current, arrived: true }
        : current,
    );
  }, []);
  useEffect(() => {
    if (!flight?.dismissKeyboard || flight.destination) return;
    // If virtualization cannot supply a target promptly, reveal the ordinary
    // outgoing row and dismiss rather than holding the keyboard or a ghost.
    const timer = setTimeout(() => {
      Keyboard.dismiss();
      finish(flight.id);
    }, 120);
    return () => clearTimeout(timer);
  }, [flight?.id, flight?.destination, flight?.dismissKeyboard, finish]);
  useEffect(() => {
    if (!flight) return;
    // A queued, unmounted, disconnected, or offscreen destination never leaves
    // a hidden row behind. No history row owns a permanent animation state.
    const timer = setTimeout(() => {
      if (flight.dismissKeyboard) Keyboard.dismiss();
      finish(flight.id);
    }, flight.handOff ? SEND_HAND_OFF_LIMIT_MS : SEND_FLIGHT_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [flight?.id, finish]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") setFlight(null);
    });
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (reduced) setFlight(null);
  }, [reduced]);
  const context = useMemo(
    () => ({
      flight,
      outgoing,
      begin,
      confirm,
      cancel,
      received,
      start,
      land,
      arrive,
      hold,
      finish,
    }),
    [flight, outgoing, begin, confirm, cancel, received, start, land, arrive, hold, finish],
  );
  return (
    <Context.Provider value={context}>
      <View
        ref={root}
        collapsable={false}
        style={{ flex: 1 }}
        onLayout={() => {
          void measureSendView(root.current).then((rect) => {
            if (rect) setOrigin({ x: rect.x, y: rect.y });
          });
        }}
      >
        {children}
        {flight && (
          <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={StyleSheet.absoluteFill}
          >
            <Flight
              key={flight.id}
              flight={flight}
              origin={origin}
              finish={finish}
            />
          </View>
        )}
      </View>
    </Context.Provider>
  );
}

function Flight({
  flight,
  origin,
  finish,
}: {
  flight: PendingFlight;
  origin: { x: number; y: number };
  finish: (id: number) => void;
}) {
  const elapsed = useSharedValue(0);
  const settled = useSharedValue(false);
  const completionQueued = useSharedValue(false);
  // The destination's displacement since it was measured, carried by a
  // retarget spring (`sendGeometry.ts`): steady motion is followed exactly, a
  // step is glided over. The source is followed exactly: the text leaves from
  // where the composer is, never from where it was.
  const trackX = useSharedValue<Retarget>(RETARGET_REST);
  const trackY = useSharedValue<Retarget>(RETARGET_REST);
  const sourceShift = useSharedValue(0);
  const stableFrames = useSharedValue(0);
  const previousKeyboard = useSharedValue(0);
  // A send from Home lands on Home's bubble first; it hands over only to the
  // thread's own bubble, once that thread's list shows it.
  const handingOver = useSharedValue(awaitingHandOff(flight));
  const listHeld = useSharedValue(!!flight.listHeld);
  // While the list is still placing the row, the flight hovers short of it (`SEND_HOLD_CAP`): a late move of the row
  // is followed in the air, and the last stretch starts only once the row is where it stays.
  const cap = useSharedValue(flight.listHeld ? SEND_HOLD_CAP : 1);
  const keyboard = useReanimatedKeyboardAnimation();
  const { colors } = useTheme();
  const destination = flight.destination;
  const keyboardAtSend = flight.keyboardAtSend ?? 0;
  const progress = useDerivedValue(() =>
    Math.min(
      cap.get(),
      sendProgress(
        elapsed.get(),
        keyboardAtSend,
        flight.dismissKeyboard ? keyboard.height.get() : keyboardAtSend,
      ),
    ),
  );
  const bubbleRef = destination?.bubbleRef;
  const bubbleRect = destination?.bubble;
  const anchorRef = flight.anchor?.ref;
  const anchorRect = flight.anchor?.rect;
  const waiting = awaitingHandOff(flight);
  useEffect(() => {
    handingOver.set(waiting);
  }, [waiting, handingOver]);
  useEffect(() => {
    listHeld.set(!!flight.listHeld);
    if (flight.listHeld) cap.set(SEND_HOLD_CAP);
    else cap.set(withTiming(1, { duration: 180, easing: Easing.bezier(0.23, 1, 0.32, 1) }));
  }, [flight.listHeld, listHeld, cap]);
  // One geometry read per frame, only while a send is in flight. All parts
  // share the bubble's displacement as the keyboard and list move underneath,
  // and the source's as the composer's dock moves (its bottom edge: the card is
  // anchored to the dock, so a card that changes height still reads right).
  useFrameCallback((frame) => {
    const dt = frame.timeSincePreviousFrame ?? 16;
    if (anchorRef && anchorRect) {
      const at = measure(anchorRef);
      if (at) sourceShift.set(at.pageY + at.height - (anchorRect.y + anchorRect.height));
    }
    if (!bubbleRef || !bubbleRect) return;
    // Displacement from the rect the overlay was laid out on. After a hand-off
    // this measures the thread's bubble against Home's rect: the same spot by
    // design, and any difference glides.
    const target = measure(bubbleRef);
    const x = target ? target.pageX - bubbleRect.x : trackX.get().raw;
    const y = target ? target.pageY - bubbleRect.y : trackY.get().raw;
    const keyboardHeight = keyboard.height.get();
    const stable =
      !!target &&
      Math.abs(x - trackX.get().raw) < 0.5 &&
      Math.abs(y - trackY.get().raw) < 0.5 &&
      Math.abs(keyboardHeight - previousKeyboard.get()) < 0.5;
    stableFrames.set(stable ? stableFrames.get() + 1 : 0);
    previousKeyboard.set(keyboardHeight);
    trackX.set(stepRetarget(trackX.get(), x, dt));
    trackY.set(stepRetarget(trackY.get(), y, dt));
    // RN may be busy when this is queued. Keep measuring the visible overlay
    // until React actually removes it, including any final keyboard/list shift.
    if (
      !completionQueued.get() &&
      settled.get() &&
      progress.get() >= 0.999 &&
      stableFrames.get() >= 2 &&
      retargetSettled(trackX.get()) &&
      retargetSettled(trackY.get()) &&
      !handingOver.get() &&
      !listHeld.get()
    ) {
      completionQueued.set(true);
      scheduleOnRN(finish, flight.id);
    }
  });
  const tracking = useAnimatedStyle(() => {
    const offset = sendEndpointShift(
      progress.get(),
      anchorRect
        ? sourceShift.get()
        : flight.dismissKeyboard
          ? Math.abs(keyboardAtSend) - Math.abs(keyboard.height.get())
          : 0,
      retargetShown(trackX.get()),
      retargetShown(trackY.get()),
    );
    // Lift: text, bubble and attachments rise together and land flush.
    const lift = SEND_LIFT * Math.sin(Math.PI * Math.min(1, progress.get()));
    return {
      transform: [{ translateX: offset.x }, { translateY: offset.y - lift }],
    };
  });
  const landed = !!destination;
  useEffect(() => {
    if (!landed) return;
    // Start both motions from the measured source, before the keyboard moves.
    // A fast departure makes the detachment visible on the first frames.
    // Keyed on landing, not on the destination: a hand-off never restarts it.
    if (flight.dismissKeyboard) Keyboard.dismiss();
    const timing = { duration: 280, easing: Easing.bezier(0.23, 1, 0.32, 1) };
    elapsed.set(
      withTiming(1, timing, (done) => {
        if (done) settled.set(true);
      }),
    );
  }, [landed, flight.dismissKeyboard, elapsed, settled]);
  const textSurface = destination?.surface;
  const sourceText = flight.sources.text?.rect;
  const background = useAnimatedStyle(() => {
    const to = textSurface;
    const text = sourceText;
    const p = progress.get();
    const travel = sendTravel(p);
    if (!to || !text) return { opacity: p };
    const from = {
      x: text.x - 8,
      y: text.y - 4,
      width: text.width + 16,
      height: text.height + 8,
    };
    // The bubble lifts out of the glass card: its surface is there from the
    // first frame, hugging the typed text, and grows to its own padding as it
    // travels (opaque by 20 % of the flight), so text and bubble read as one
    // object leaving the card. The whole flight rises SEND_LIFT above its path
    // mid-way (`tracking`).
    return {
      opacity: sendSurfaceOpacity(p),
      width: from.width + (to.width - from.width) * p,
      height: from.height + (to.height - from.height) * p,
      transform: [
        { translateX: (from.x - to.x) * (1 - travel.x) },
        { translateY: (from.y - to.y) * (1 - travel.y) },
      ],
    };
  });
  return (
    <Animated.View style={[StyleSheet.absoluteFill, tracking]}>
      {destination?.surface && (
        <Animated.View
          style={[
            {
              position: "absolute",
              left: destination.surface.x - origin.x,
              top: destination.surface.y - origin.y,
              width: destination.surface.width,
              height: destination.surface.height,
              backgroundColor: colors.raised,
              borderRadius: 22,
              borderBottomEndRadius: 7,
            },
            background,
          ]}
        />
      )}
      {flight.message.parts.map((part, index) => {
        const key = sendPartKey(part, index);
        const source = flight.sources[key];
        const target = destination?.parts[key];
        if (!source && !target) return null;
        return (
          <FlyingPart
            key={`${key}:${index}`}
            part={part}
            source={source}
            target={target}
            origin={origin}
            progress={progress}
            shape={progress}
          />
        );
      })}
    </Animated.View>
  );
}

function FlyingPart({
  part,
  source,
  target,
  origin,
  progress,
  shape,
}: {
  part: UserMessage["parts"][number];
  source?: SendSource;
  target?: SendRect;
  origin: { x: number; y: number };
  progress: ReturnType<typeof useSharedValue<number>>;
  shape: ReturnType<typeof useSharedValue<number>>;
}) {
  const from = source?.rect ?? target!;
  const to = target ?? from;
  const style = useAnimatedStyle(() => {
    const p = progress.get();
    const s = shape.get();
    const travel = sendTravel(p);
    return {
      opacity: source ? 1 : p,
      transform: [
        {
          translateX:
            (from.x + from.width / 2 - to.x - to.width / 2) * (1 - travel.x),
        },
        {
          translateY:
            (from.y + from.height / 2 - to.y - to.height / 2) * (1 - travel.y),
        },
        { scaleX: from.width / to.width + (1 - from.width / to.width) * s },
        { scaleY: from.height / to.height + (1 - from.height / to.height) * s },
      ],
    };
  });
  if (part.type === "text")
    return (
      <FlyingText
        part={part}
        from={from}
        to={to}
        origin={origin}
        progress={progress}
      />
    );
  if (imageSource(part, source?.uri))
    return (
      <FlyingImage
        part={part}
        source={source}
        from={from}
        to={to}
        origin={origin}
        progress={progress}
        shape={shape}
      />
    );
  return (
    <Animated.View
      style={[
        {
          position: "absolute",
          left: to.x - origin.x,
          top: to.y - origin.y,
          width: to.width,
          height: to.height,
          overflow: "hidden",
        },
        style,
      ]}
    >
      <MessagePart
        part={part}
        localUri={source?.uri}
        selectable={false}
        fillImage
      />
    </Animated.View>
  );
}

// The source and destination line wraps are laid out once. Crossfading them
// during travel keeps glyphs at their real size, even for a one-word message.
function FlyingText({
  part,
  from,
  to,
  origin,
  progress,
}: {
  part: UserMessage["parts"][number];
  from: SendRect;
  to: SendRect;
  origin: { x: number; y: number };
  progress: ReturnType<typeof useSharedValue<number>>;
}) {
  const position = useAnimatedStyle(() => ({
    transform: [
      { translateX: (to.x - from.x) * sendTravel(progress.get()).x },
      { translateY: (to.y - from.y) * sendTravel(progress.get()).y },
    ],
  }));
  const sourceFade = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0, 0.6], [1, 0], "clamp"),
  }));
  const targetFade = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0.2, 0.8], [0, 1], "clamp"),
  }));
  return (
    <Animated.View
      style={[
        {
          position: "absolute",
          left: from.x - origin.x,
          top: from.y - origin.y,
        },
        position,
      ]}
    >
      <Animated.View
        style={[
          {
            position: "absolute",
            width: from.width,
            height: from.height,
            overflow: "hidden",
          },
          sourceFade,
        ]}
      >
        <MessagePart part={part} selectable={false} />
      </Animated.View>
      <Animated.View
        style={[
          {
            position: "absolute",
            width: to.width,
            height: to.height,
            overflow: "hidden",
          },
          targetFade,
        ]}
      >
        <MessagePart part={part} selectable={false} />
      </Animated.View>
    </Animated.View>
  );
}

function FlyingImage({
  part,
  source,
  from,
  to,
  origin,
  progress,
  shape,
}: {
  part: UserMessage["parts"][number];
  source?: SendSource;
  from: SendRect;
  to: SendRect;
  origin: { x: number; y: number };
  progress: ReturnType<typeof useSharedValue<number>>;
  shape: ReturnType<typeof useSharedValue<number>>;
}) {
  const style = useAnimatedStyle(() => {
    const travel = sendTravel(progress.get());
    const width = Math.max(
      1,
      from.width + (to.width - from.width) * shape.get(),
    );
    const height = Math.max(
      1,
      from.height + (to.height - from.height) * shape.get(),
    );
    return {
      // Follow the image's center as it grows, so its size change does not
      // introduce a second trajectory on top of the right-first flight.
      width,
      height,
      borderRadius: 16 + (24 - 16) * Math.min(1, shape.get()),
      transform: [
        {
          translateX:
            (to.x + to.width / 2 - from.x - from.width / 2) * travel.x +
            (from.width - width) / 2,
        },
        {
          translateY:
            (to.y + to.height / 2 - from.y - from.height / 2) * travel.y +
            (from.height - height) / 2,
        },
      ],
    };
  });
  return (
    <Animated.Image
      fadeDuration={0}
      source={imageSource(part, source?.uri)}
      resizeMode="cover"
      style={[
        {
          position: "absolute",
          left: from.x - origin.x,
          top: from.y - origin.y,
        },
        style,
      ]}
    />
  );
}
