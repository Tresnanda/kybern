// A ```ui fence in a reply, drawn with the app's own native views (design: docs/design/intelligent-ui.md, kept outside
// the repository). The block's code runs in the native QuickJS sandbox (`modules/kybern-ui-sandbox`), never in Hermes.
//
//   UiBlock                    one fence: owns the session (from the bounded cache), feeds it the fence text as it
//   │                          streams, pauses it offscreen, implements UiHost with the thread's real paths
//   └─ UiBlockView             a session's state: the tree in a UiContext, or the source with a note when it failed
//      └─ Column → UiNodeView  one node → its renderer (`render/`)
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useWindowDimensions, View, type LayoutChangeEvent } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import type { UiJson } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { uiBlockKey, unshownAnswer, type UiBlockReplies } from "../../../../packages/kybern-client/src/ui/replies.ts";
import type { ReplySource } from "../../../../packages/kybern-client/src/userInput.ts";
import { uiSandboxAvailable } from "../../modules/kybern-ui-sandbox";
import { useApp, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { Code } from "../ui/Markdown";
import { Details } from "../ui/Problem";
import { Button, Icon, T } from "../ui/primitives";
import { CONTENT_MAX_WIDTH, gutter, useTheme } from "../ui/theme";
import { createMobileUiSession, type MobileUiSession } from "./engine";
import { askToFix, takesMessages, threadHost, type UiAction } from "./host";
import { UiContext, Width, type UiRenderContext } from "./render/context";
import { uiOpensWithTitle } from "../../../../packages/kybern-client/src/ui/sheet.ts";
import { ArrivalContext, Column } from "./render";
import { Sheet } from "./render/surface";
import { useBlockReplies } from "./replies";
import { acquireUiSession, releaseUiSession } from "./sessions";

/** The reply column's width before the first layout pass, so a block's first frame is already laid out for it. */
function useColumnWidth() {
  const { width } = useWindowDimensions();
  return Math.round(Math.min(CONTENT_MAX_WIDTH, width) - gutter(width) * 2);
}

/** Where a block is: its column's width (a good guess before the first layout) and what its host reads when it asks. */
export function useBlockPlace() {
  const { dark } = useTheme();
  const reduced = useReducedMotion();
  const estimate = useColumnWidth();
  const [measured, setMeasured] = useState(0);
  const width = measured || estimate;
  // Beside a sidebar, or indented in the work tree, the column is narrower than the window says: read it before the
  // first paint, so a block is never laid out twice.
  const ref = useRef<View>(null);
  useLayoutEffect(() => {
    const found = Math.round(ref.current?.getBoundingClientRect().width ?? 0);
    if (found) setMeasured(found);
  }, []);
  const onLayout = useCallback((e: LayoutChangeEvent) => setMeasured(Math.round(e.nativeEvent.layout.width)), []);
  // The host reads the latest theme and width when the block asks, not the first ones.
  const live = useRef({ dark, reducedMotion: reduced, width });
  live.current = { dark, reducedMotion: reduced, width };
  return { ref, onLayout, width, live };
}

/** Whether the thread a block is in takes messages, so whether the block can reply. The thread may be another machine's. */
export function useTakesMessages(threadId: string) {
  const listed = useApp().threads.find((t) => t.id === threadId);
  const open = useThreadValue(threadId, threadOfSnapshot);
  return takesMessages(listed ?? open);
}
const threadOfSnapshot = (snapshot: ThreadState) => snapshot.thread;

/**
 * The block in the transcript. `messageKey` (`uiMessageKey`) and `fence` name it: the live row and the settled answer
 * share one session, and a reply says where it came from. `complete`: the fence closed; `settled`: the whole message
 * arrived. `active`: the row is on screen in the focused thread; timers stop otherwise.
 */
export const UiBlock = memo(function UiBlock({ source, complete, settled, messageKey, fence, threadId, active = true }: { source: string; complete: boolean; settled: boolean; messageKey: string; fence: number; threadId: string; active?: boolean }) {
  const { ref, onLayout, width, live } = useBlockPlace();
  const cacheKey = uiBlockKey(messageKey, fence);
  const from = useMemo<ReplySource>(() => ({ message_id: messageKey, fence }), [messageKey, fence]);
  const replies = useBlockReplies(threadId, from);
  const canReply = useTakesMessages(threadId);
  const host = useMemo(() => threadHost(threadId, from, () => ({ ...live.current })), [threadId, from]);
  const [session, setSession] = useState<MobileUiSession | null>(null);
  useEffect(() => {
    const held = acquireUiSession(cacheKey, () => createMobileUiSession(host));
    setSession(held);
    return () => releaseUiSession(cacheKey, held);
  }, [cacheKey, host]);
  useEffect(() => {
    session?.update(source, complete);
  }, [session, source, complete]);
  useEffect(() => {
    session?.setVisible(active);
  }, [session, active]);
  const fix = useCallback((failure: Failure) => askToFix(threadId, { source: from, code: source, ...failure }), [threadId, from, source]);
  return (
    <View ref={ref} onLayout={onLayout} style={{ minWidth: 0 }}>
      {session ? <UiBlockView session={session} source={source} live={!complete} width={width} threadId={threadId} act={host.act} replies={replies} canReply={canReply} onFix={settled && canReply ? fix : undefined} /> : null}
    </View>
  );
});

const NOTHING = () => {};
type Failure = { message: string; detail?: string };

/** A session drawn: the gallery uses it directly with its own sessions. `live`: the reply was still streaming when the
 *  block appeared; only then do its new parts fade in. */
export const UiBlockView = memo(function UiBlockView({
  session,
  source,
  live = false,
  width,
  threadId,
  interactive = true,
  act = NOTHING,
  replies,
  canReply = true,
  onFix,
  outcomeBelow = false,
  picture,
}: {
  session: MobileUiSession;
  source: string;
  live?: boolean;
  width: number;
  threadId: string | null;
  interactive?: boolean;
  act?: (action: UiAction) => void;
  /** What the conversation says about the block; undefined where there is none (the gallery). */
  replies?: UiBlockReplies | null;
  canReply?: boolean;
  onFix?: (failure: Failure) => void;
  /** Something under the block says how it was answered. */
  outcomeBelow?: boolean;
  /** A fixture's picture as an address (the gallery, which has no thread to read one through). */
  picture?: (src: string) => string | null;
}) {
  const store = useMemo(() => ({ subscribe: session.subscribe.bind(session), get: session.state.bind(session) }), [session]);
  const state = useSyncExternalStore(store.subscribe, store.get);
  const latest = useRef({ source, act });
  latest.current = { source, act };
  const context = useMemo<UiRenderContext>(
    () => ({
      send: (handler: string, args: UiJson[]) => session.send(handler, args),
      act: (action) => latest.current.act(action),
      threadId,
      interactive,
      kept: session.kept,
      replied: session.replied,
      source: () => latest.current.source,
      canReply,
      ...(replies !== undefined ? { replies } : {}),
      ...(picture ? { picture } : {}),
    }),
    [session, threadId, interactive, replies, canReply, picture],
  );
  const arrival = useArrival(session, live);
  if (state.status === "failed") return <FailedBlock source={source} failure={state.error ?? { message: "This interface could not be drawn" }} asked={!!replies?.fixAsked} onFix={onFix} />;
  if (!state.nodes.length) return <Waiting on={live || state.status === "streaming"} />;
  const answer = outcomeBelow ? null : unshownAnswer(state.nodes, replies);
  return (
    <UiContext.Provider value={context}>
      <Width value={width}>
        <ArrivalContext.Provider value={arrival}>
          {uiOpensWithTitle(state.nodes) ? <Sheet><Column nodes={state.nodes} /></Sheet> : <Column nodes={state.nodes} />}
        </ArrivalContext.Provider>
        {answer ? <Answered label={answer.label} /> : null}
      </Width>
    </UiContext.Provider>
  );
});

/** A block's script arrives before anything it draws. Under this it is no wait; past it, one quiet line holds the place. */
const WAIT_MS = 500;
function Waiting({ on }: { on: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) return setShown(false);
    const timer = setTimeout(() => setShown(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, [on]);
  return shown ? (
    <T variant="footnote" tone="secondary" accessibilityLiveRegion="polite">
      Preparing a view…
    </T>
  ) : null;
}

/** An answer no `Choice` of the block shows (a button that replied): one quiet line under it. */
export function Answered({ label }: { label: string }) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityLabel={`Answered: ${label}`} style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 10, minWidth: 0 }}>
      <Icon name="checkmark" size={15} color={colors.secondary} />
      <T variant="footnote" tone="secondary" numberOfLines={2} style={{ flexShrink: 1 }}>
        {`Answered: ${label}`}
      </T>
    </View>
  );
}

/** Parts fade in while the reply streams, up to the commit that completes the block. What was there when the row
 *  mounted, and anything the block shows later in answer to the reader, is simply there. */
function useArrival(session: MobileUiSession, live: boolean) {
  return useMemo(() => {
    const there = new Set(session.state().nodes.map((n) => n.id));
    let open = live;
    const stop = session.subscribe((state) => {
      if (state.status === "streaming") return;
      stop();
      // After React has drawn this commit.
      setTimeout(() => (open = false), 60);
    });
    return { fresh: (id: string) => open && !!id && !there.has(id) };
  }, [session]);
}

/** A block that cannot run: its source as code, a one-line note and one way on; the technical text behind Show details. */
function FailedBlock({ source, failure, asked, onFix }: { source: string; failure: Failure; asked: boolean; onFix?: (failure: Failure) => void }) {
  // Expo Go and builds from before the sandbox module have no runtime for blocks: say so instead of blaming the block.
  const note = uiSandboxAvailable ? failure.message : "Update the app to see this as an interactive block";
  return (
    <View style={{ minWidth: 0, gap: 10 }}>
      <Code flush text={source || " "} language="ui" />
      <T variant="subhead" tone="secondary">
        {note}
      </T>
      {uiSandboxAvailable && (asked || onFix) ? (
        <View style={{ flexDirection: "row" }}>
          <Button size="medium" disabled={asked} onPress={() => onFix?.(failure)}>
            {asked ? "Asked to fix" : "Ask to fix"}
          </Button>
        </View>
      ) : null}
      {failure.detail && uiSandboxAvailable ? <Details text={failure.detail} /> : null}
    </View>
  );
}
