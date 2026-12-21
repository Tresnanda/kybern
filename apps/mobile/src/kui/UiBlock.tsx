// A ```ui fence in a reply, drawn with the app's own native views (design: docs/design/intelligent-ui.md, kept outside
// the repository). The block's code runs in the native QuickJS sandbox (`modules/kybern-ui-sandbox`), never in Hermes.
//
//   UiBlock                    one fence: owns the session (from the bounded cache), feeds it the fence text as it
//   │                          streams, pauses it offscreen, implements UiHost with the thread's real paths
//   └─ UiBlockView             a session's state: the tree in a UiContext, or the source with a note when it failed
//      └─ UiNodeView (memo)    one node → its renderer (`render/`)
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import type { UiBlockSession, UiHost, UiHostAction, UiJson } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { uiSandboxAvailable } from "../../modules/kybern-ui-sandbox";
import { Code } from "../ui/Markdown";
import { Details } from "../ui/Problem";
import { T } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import { createMobileUiSession } from "./engine";
import { threadHost } from "./host";
import { BLOCK_GAP, UiContext, type UiRenderContext } from "./render/context";
import { UiChildren } from "./render";
import { acquireUiSession, releaseUiSession } from "./sessions";

/**
 * The block in the transcript. `cacheKey` is `<message id>:<fence index>`, so the live row and the settled answer
 * share one session. `active`: the row is on screen in the focused thread; timers stop otherwise.
 */
export const UiBlock = memo(function UiBlock({
  source,
  complete,
  cacheKey,
  threadId,
  active = true,
}: {
  source: string;
  complete: boolean;
  cacheKey: string;
  threadId: string | null;
  active?: boolean;
}) {
  const { dark } = useTheme();
  const reduced = useReducedMotion();
  const [width, setWidth] = useState(0);
  // The host reads the latest theme and width when the block asks, not the first ones.
  const live = useRef({ dark, reducedMotion: reduced, width });
  live.current = { dark, reducedMotion: reduced, width };
  const host = useMemo<UiHost>(() => {
    const environment = () => ({ ...live.current });
    return threadId ? threadHost(threadId, environment) : { environment, act() {} };
  }, [threadId]);
  const [session, setSession] = useState<UiBlockSession | null>(null);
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
  return (
    <View onLayout={(e) => setWidth(Math.round(e.nativeEvent.layout.width))} style={{ minWidth: 0 }}>
      {session ? <UiBlockView session={session} source={source} threadId={threadId} interactive={!!threadId} act={host.act} /> : null}
    </View>
  );
});

/** A session drawn: the gallery uses it directly with its own sessions. */
export function UiBlockView({
  session,
  source,
  threadId,
  interactive = true,
  act,
}: {
  session: UiBlockSession;
  source?: string;
  threadId: string | null;
  interactive?: boolean;
  act?: (action: UiHostAction) => void;
}) {
  const store = useMemo(() => ({ subscribe: session.subscribe.bind(session), get: session.state.bind(session) }), [session]);
  const state = useSyncExternalStore(store.subscribe, store.get);
  const context = useMemo<UiRenderContext>(
    () => ({ dispatch: (handler: string, args: UiJson[]) => session.dispatch(handler, args), act: act ?? (() => {}), threadId, interactive }),
    [session, threadId, interactive, act],
  );
  if (state.status === "failed") return <FailedBlock source={source ?? ""} message={state.error?.message ?? "This interface could not be drawn"} detail={state.error?.detail} />;
  return (
    <UiContext.Provider value={context}>
      <View style={{ gap: BLOCK_GAP, minWidth: 0 }}>
        <UiChildren nodes={state.nodes} />
      </View>
    </UiContext.Provider>
  );
}

/** A block that cannot run: its source as code, a one-line note under it and the technical text behind Show details. */
function FailedBlock({ source, message, detail }: { source: string; message: string; detail?: string }) {
  // Expo Go and builds from before the sandbox module have no runtime for blocks: say so instead of blaming the block.
  const note = uiSandboxAvailable ? message : "Update the app to see this as an interactive block";
  return (
    <View style={{ minWidth: 0 }}>
      <Code text={source || " "} language="ui" />
      <View style={{ gap: 2, alignItems: "flex-start" }}>
        <T variant="footnote" tone="secondary">
          {note}
        </T>
        {detail && uiSandboxAvailable ? <Details text={detail} /> : null}
      </View>
    </View>
  );
}
