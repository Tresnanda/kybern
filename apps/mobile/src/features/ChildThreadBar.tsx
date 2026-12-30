// The bar a child thread shows above its composer (parity P1-4): a provider subagent
// or a delegated agent says what state it is in, for how long, and can be stopped.
// The way back to the conversation that started it is the header breadcrumb.
import { useEffect, useState } from "react";
import { View } from "react-native";
import { threadPlace } from "../../../../packages/kybern-client/src/threadPlace";
import {
  canStopDelegation,
  childEndedAt,
  childStarting,
  childStartedAt,
  childState,
  delegationRoleLabel,
  isChildWorking,
  withPending,
  workspaceLabel,
} from "../../../../packages/kybern-client/src/delegations";
import {
  isRemoteChildThread,
  formatElapsed,
  subagentBarState,
  subagentDetail,
  subagentTypeLabel,
} from "../../../../packages/kybern-client/src/subagents";
import type { Thread } from "../state/protocol";
import { errorText, machineHub, rpc, useMachineView, useThreadLive } from "../state/runtime";
import { useThreadWaits } from "../state/surfaced";
import { showToast } from "../ui/Toast";
import { T, Tap, styles } from "../ui/primitives";
import { StatusGlyph } from "../ui/TaskGlyphs";

function useTick(live: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

export function ChildThreadBar({ thread }: { thread?: Thread | null }) {
  const view = useMachineView();
  const live = useThreadLive(thread?.id);
  const working = !!thread && isChildWorking(thread);
  const now = useTick(working);
  const [stopping, setStopping] = useState(false);
  const waits = useThreadWaits();
  const wait = thread ? waits.get(thread.id) : undefined;
  if (!thread || (!thread.subagent && !thread.delegation)) return null;
  const started = childStartedAt(thread);
  const ended = childEndedAt(thread);
  // The clock runs from when the agent starts, not while its sandbox is made ready. Waiting on the reader is not working
  // either: it stands still from the request on.
  const elapsed = started && !childStarting(thread) ? (ended ?? wait?.since ?? now) - started : null;
  let label: string;
  let detail: string | null;
  const state = withPending(childState(thread), wait?.kind);
  if (thread.subagent) {
    label = subagentBarState(thread, elapsed).label;
    detail = [subagentTypeLabel(thread.subagent.agent_type), subagentDetail(thread)?.text].filter(Boolean).join(" · ") || null;
  } else {
    label = elapsed != null && elapsed > 0 ? `${state.word} · ${formatElapsed(elapsed)}` : state.word;
    detail = [delegationRoleLabel(thread.delegation!.role), workspaceLabel(thread.delegation!, thread.sandbox)].join(" · ");
  }
  // A child another machine started runs on its own machine: say which. One in a sandbox runs at its service, which the
  // workspace already names, never on the machine that keeps it (`threadPlace`).
  if (view.machines.length > 1 && isRemoteChildThread(thread)) {
    const place = threadPlace({ sandbox: thread.sandbox, machineId: machineHub().machineOfThread(thread.id) });
    const name = place.kind === "machine" ? view.machines.find((machine) => machine.machineId === place.machineId)?.name : undefined;
    if (name) detail = [detail, `Runs on ${name}`].filter(Boolean).join(" · ");
  }
  const stoppable = thread.subagent ? working : canStopDelegation(thread);
  async function stop() {
    setStopping(true);
    try {
      await rpc("threads.interrupt", { thread_id: thread!.id });
      showToast(`Stopped ${thread!.title || "the agent"}`);
    } catch (e) {
      showToast(errorText(e, `stop ${thread!.title || "the agent"}`));
    } finally {
      setStopping(false);
    }
  }
  return (
    <View style={[styles.line, { gap: 8, minHeight: 44 }]}>
      <StatusGlyph phase={thread.subagent?.status === "pending" ? "queued" : state.phase} size={15} animated={working} />
      <View style={{ flex: 1 }}>
        <T variant="caption" style={{ fontVariant: ["tabular-nums"] }} numberOfLines={1}>
          {label}
        </T>
        {detail ? (
          <T variant="caption" tone="secondary" numberOfLines={1}>
            {detail}
          </T>
        ) : null}
      </View>
      {stoppable && (
        <Tap
          label={`Stop ${thread.title || "agent"}`}
          disabled={!live || stopping}
          onPress={() => void stop()}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}
        >
          <T variant="caption" tone="negative" style={{ fontWeight: "500" }}>
            {stopping ? "Stopping…" : "Stop"}
          </T>
        </Tap>
      )}
    </View>
  );
}
