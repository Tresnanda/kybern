// Agents a thread has at work in sandboxes: the one line at the end of its conversation, and the head of the Agents sheet with
// what they cost and "Stop all". The words and the grouping are the desktop's (`packages/kybern-client/src/sandboxAgents.ts`).
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import {
  groupSandboxAgents,
  sandboxAgentsLine,
  sandboxAgentsPrice,
  sandboxAgentsRunning,
  sandboxAgentsStopped,
  type SandboxAgentsGroup,
} from "../../../../packages/kybern-client/src/sandboxAgents";
import type { ThreadWait } from "../../../../packages/kybern-client/src/surfacedRequests";
import { threadRow } from "../state/agents";
import type { AgentBox } from "./agentsListModel";
import { SANDBOX_AGENTS_CHANGED_NOTIFICATION, SANDBOXES_FEATURE, type SandboxAgentsSummary, type Thread } from "../state/protocol";
import { rpc, threadClient, threadMachine, threadSupports, useThreadLive } from "../state/runtime";
import { failedToast } from "../ui/failedToast";
import { Button, Icon, T, Tap, styles } from "../ui/primitives";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { useTheme } from "../ui/theme";
import { showToast } from "../ui/Toast";

export interface SandboxAgents {
  line: string;
  price: string | null;
  groups: SandboxAgentsGroup<Thread>[];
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
    return { line: sandboxAgentsLine(own), price: sandboxAgentsPrice(own), groups: groupSandboxAgents(own, threads) };
  }, [own, known, deeper]);
}

/** The groups as the Agents sheet lists them. */
export const sandboxRows = (groups: readonly SandboxAgentsGroup<Thread>[], now: number, waits: ReadonlyMap<string, ThreadWait>): AgentBox[] =>
  groups.map(({ key, service, title, agents }) => ({ key, service, title, rows: agents.map((thread) => threadRow(thread, now, waits.get(thread.id))) }));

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

/** The top of the Agents sheet: the same line, and "Stop all". Their work is saved first, so nothing asks. */
export function SandboxAgentsHead({ threadId, agents }: { threadId: string; agents: SandboxAgents }) {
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
  return (
    <View style={[styles.line, { gap: 12, paddingVertical: 8 }]}>
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="label">{agents.line}</T>
        {agents.price ? (
          <T variant="caption" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
            {agents.price}
          </T>
        ) : null}
      </View>
      <Button size="small" busy={busy} onPress={() => void stop()} label="Stop all agents in sandboxes">
        Stop all
      </Button>
    </View>
  );
}
