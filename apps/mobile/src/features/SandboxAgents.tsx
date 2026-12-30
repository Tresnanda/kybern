// Agents a thread has at work in sandboxes: the one line at the end of its conversation, and in the Agents sheet a card for
// each sandbox with who is in it, and "Stop all". The words and the grouping are the desktop's (`packages/kybern-client/src/sandboxAgents.ts`).
import { useEffect, useMemo, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import {
  sandboxAgentsLine,
  sandboxAgentsPrice,
  sandboxAgentsRunning,
  sandboxAgentsStopped,
} from "../../../../packages/kybern-client/src/sandboxAgents";
import { agentBoxes, type AgentBox, type BoxAgent } from "./agentsListModel";
import { SANDBOX_AGENTS_CHANGED_NOTIFICATION, SANDBOXES_FEATURE, type SandboxAgentsSummary, type Thread } from "../state/protocol";
import { useThreadWaits } from "../state/surfaced";
import { rpc, threadClient, threadMachine, threadSupports, useThreadLive } from "../state/runtime";
import { failedToast } from "../ui/failedToast";
import { Button, Icon, T, Tap, styles } from "../ui/primitives";
import { GlassSurface } from "../ui/glass";
import { ProviderMark } from "../ui/ProviderMark";
import { ServiceTile } from "../ui/ServiceTile";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { showToast } from "../ui/Toast";

export interface SandboxAgents {
  line: string;
  price: string | null;
  summary: SandboxAgentsSummary;
  /** The threads in it that the phone knows. */
  threads: ReadonlyMap<string, Thread>;
}

const NONE: readonly Thread[] = [];

/** `null` while none of the thread's agents work in a sandbox. `known` are the threads it started, as the phone has them. */
export function useSandboxAgents(threadId: string, known: readonly Thread[] = NONE, active = true): SandboxAgents | null {
  const live = useThreadLive(threadId);
  const [summary, setSummary] = useState<SandboxAgentsSummary | null>(null);
  useEffect(() => {
    if (!threadId || !live || !active || !threadSupports(threadId, SANDBOXES_FEATURE)) return;
    let current = true;
    let told = false;
    const off = threadClient(threadId)?.onNotification(SANDBOX_AGENTS_CHANGED_NOTIFICATION, (params) => {
      const next = params as SandboxAgentsSummary | null;
      if (!current || next?.thread_id !== threadId) return;
      told = true;
      setSummary(next);
    });
    // A notification that arrived first is newer than this answer.
    rpc("sandboxes.agents.get", { thread_id: threadId }).then(
      (next) => {
        if (current && !told) setSummary(next);
      },
      () => {
        // The line isn't there; the next change brings it.
      },
    );
    return () => {
      current = false;
      off?.();
    };
  }, [threadId, live, active]);
  const own = summary?.thread_id === threadId && sandboxAgentsRunning(summary) ? summary : null;
  // The threads an agent started itself aren't among this thread's own.
  const [deeper, setDeeper] = useState<Record<string, Thread>>({});
  const missing = own
    ? own.sandboxes
        .flatMap((box) => box.agents)
        .filter((id) => !deeper[id] && !known.some((thread) => thread.id === id))
        .join(" ")
    : "";
  useEffect(() => {
    if (!missing) return;
    let current = true;
    const machine = threadMachine(threadId);
    for (const id of missing.split(" "))
      rpc("threads.get", { thread_id: id, transcript_limit: 1, include_tool_output: false }, machine).then(
        ({ thread }) => {
          if (current) setDeeper((all) => ({ ...all, [id]: thread }));
        },
        () => {
          // It ended and was removed meanwhile.
        },
      );
    return () => {
      current = false;
    };
  }, [missing, threadId]);
  return useMemo(() => {
    if (!own) return null;
    const threads = new Map([...Object.values(deeper), ...known].map((thread) => [thread.id, thread]));
    return { line: sandboxAgentsLine(own), price: sandboxAgentsPrice(own), summary: own, threads };
  }, [own, known, deeper]);
}

/** The sheet's cards, kept current; none while no agent works in a sandbox. */
export function useAgentBoxes(agents: SandboxAgents | null, now: number): AgentBox[] {
  const waits = useThreadWaits();
  return useMemo(() => (agents ? agentBoxes(agents.summary, agents.threads, waits, now) : []), [agents, waits, now]);
}

/** "2 sandboxes · 5 agents · about $0.25 an hour", at the end of the conversation. */
export function SandboxAgentsRow({ threadId, childThreads, active, onPress }: { threadId: string; childThreads: readonly Thread[]; active: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const agents = useSandboxAgents(threadId, childThreads, active);
  if (!agents) return null;
  const spoken = [agents.line, agents.price].filter(Boolean).join(", ");
  return (
    <Tap label={`${spoken}. Open agents`} onPress={onPress} style={[styles.line, { gap: 10, minHeight: 44 }]}>
      <View style={{ width: 14, alignItems: "center" }}>
        <StatusGlyph phase="working" size={14} animated={active} />
      </View>
      {/* A price that doesn't fit beside the line goes under it whole. */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", flexShrink: 1, columnGap: 8 }}>
        <T variant="caption" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
          {agents.line}
        </T>
        {agents.price ? (
          <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
            {agents.price}
          </T>
        ) : null}
      </View>
      <Icon name="chevron.right" size={9} color={colors.muted} />
    </Tap>
  );
}

/** Stops every agent in a sandbox. Their work is saved first, so nothing asks. */
export function useStopAll(threadId: string): { busy: boolean; stop: () => void } {
  const [busy, setBusy] = useState(false);
  const stop = async () => {
    setBusy(true);
    try {
      const { stopped } = await rpc("sandboxes.agents.stop", { thread_id: threadId });
      const said = sandboxAgentsStopped(stopped.length);
      if (stopped.length) showToast(`${said.title}. ${said.body}`);
    } catch (e) {
      failedToast(e, "stop the agents", { params: { thread_id: threadId } });
    } finally {
      setBusy(false);
    }
  };
  return { busy, stop: () => void stop() };
}

/** One agent in its sandbox's card. A row opens the agent; one that waits is answered with Review. */
function BoxRow({ row, onOpen, onReview }: { row: BoxAgent; onOpen: () => void; onReview: () => void }) {
  // Large text and "Review" leave too little of a title on one line to tell the agents apart.
  const lines = useWindowDimensions().fontScale > 1.3 ? 2 : 1;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
      <Tap label={`${row.title}, ${row.state}`} onPress={onOpen} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingVertical: 7 }}>
        <View style={{ width: 20, alignItems: "center" }}>{row.provider ? <ProviderMark kind={row.provider} size={18} /> : null}</View>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <T variant="rowTitle" numberOfLines={lines}>
            {row.title}
          </T>
          <T variant="footnote" tone={row.phase === "failed" ? "negative" : "secondary"} numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
            {row.state}
          </T>
        </View>
      </Tap>
      {row.phase === "waiting" && (
        <Button size="small" capsule role="prominent" label={`Review ${row.title}`} onPress={onReview}>
          Review
        </Button>
      )}
    </View>
  );
}

/** A sandbox as a card, like Home's tiles: whose it is, what it is called, what it costs, and who is in it. */
export function SandboxBox({ box, onOpen, onReview }: { box: AgentBox; onOpen: (row: BoxAgent) => void; onReview: (row: BoxAgent) => void }) {
  return (
    <GlassSurface radius={radius.lg} lift="small" style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: box.rows.length ? 6 : 14 }}>
      <View accessible style={{ flexDirection: "row", alignItems: "center", gap: 10, marginBottom: box.rows.length ? space.xs : 0 }}>
        {box.service ? <ServiceTile service={box.service} size={24} /> : <StatusGlyph phase="queued" size={14} />}
        <T variant="sectionHeader" accessibilityRole="header" numberOfLines={1} style={{ flex: 1 }}>
          {box.title}
        </T>
        {box.price ? (
          <T variant="footnote" tone="muted" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
            {box.price}
          </T>
        ) : null}
      </View>
      {box.rows.map((row) => (
        <BoxRow key={row.key} row={row} onOpen={() => onOpen(row)} onReview={() => onReview(row)} />
      ))}
    </GlassSurface>
  );
}
