import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { defaultOverrideText } from "../../../../packages/kybern-client/src/coordinatorSettings";
import { mergeChildren, remoteChildrenOf } from "../machines/remoteChildren";
import type { Thread } from "../state/protocol";
import { childIsRunning, childStatusWord, sortChildren } from "../state/orchestration";
import { machineHub, rpc, useApp, useMachineView, useThreadLive } from "../state/runtime";
import { Icon, T, Tap, styles } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { useTheme } from "../ui/theme";

const POLL_MS = 5000;

/**
 * Threads this one started: delegated agents and subagents. They are left out of
 * the library, so the Agents sheet is how you reach them. A child's own progress
 * does not reach this thread's events, so the list reloads when the parent moves
 * and polls while anything runs. A thread on another machine is read from that machine
 * (and follows its `threads.changed`); a child another machine started under it joins from the
 * merged lists and opens on its own machine.
 */
export function useChildThreads(thread?: Thread | null, active = true): Thread[] {
  const [children, setChildren] = useState<Thread[]>([]);
  const generation = useRef(0);
  const id = thread?.id;
  const view = useMachineView();
  // The machine that owns the thread: `threads.list` takes a parent id, which does not name a machine by itself.
  const owner = id && view.machines.length > 1 ? machineHub().machineOfThread(id) : undefined;
  const connected = useThreadLive(id);
  const load = useCallback(async () => {
    if (!id || !connected) return;
    const current = ++generation.current;
    try {
      const result = await rpc(
        "threads.list",
        { parent_thread_id: id, include_archived: true },
        owner,
      );
      if (current === generation.current) setChildren(sortChildren(result.threads));
    } catch {
      // Keep the last list; the next change or poll retries.
    }
  }, [id, connected, owner]);
  useEffect(() => {
    setChildren([]);
  }, [id]);
  useEffect(() => {
    void load();
    return () => {
      generation.current++;
    };
  }, [load, thread?.last_seq, thread?.status]);
  // A thread on another machine: that machine's list changes reach the phone as `threads.changed`.
  useEffect(() => {
    if (!active || !id || !owner || owner === machineHub().primaryMachineId) return;
    try {
      return machineHub().set.handleFor(owner).onNotification("threads.changed", () => void load());
    } catch {
      return;
    }
  }, [active, id, owner, load]);
  const remote = useMemo(
    () => (id && owner ? remoteChildrenOf(view.threads.all, owner, id) : []),
    [view, id, owner],
  );
  const all = useMemo(() => mergeChildren(children, remote), [children, remote]);
  const running = all.some(childIsRunning);
  useEffect(() => {
    if (!active || (!running && thread?.status !== "running")) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, running, thread?.status, load]);
  return all;
}

/**
 * Threads this one started (delegated agents and subagents), above the composer: one
 * line with the count, opening to a row per child. Each row opens the child.
 */
export function ChildThreads({ thread, items }: { thread?: Thread | null; items: readonly Thread[] }) {
  const app = useApp();
  const { colors } = useTheme();
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [thread?.id]);
  if (!thread || items.length === 0) return null;
  const running = items.filter(childIsRunning).length;
  return (
    <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", paddingHorizontal: 20 }}>
      <Tap
        static
        expanded={expanded}
        label={`${expanded ? "Hide" : "Show"} ${items.length} started agents`}
        onPress={() => setExpanded((value) => !value)}
        style={[styles.line, { minHeight: 48, gap: 8 }]}
      >
        <Icon name="person.2" size={18} />
        <T variant="caption" style={{ flex: 1 }}>
          {items.length} {items.length === 1 ? "agent" : "agents"}
        </T>
        {running > 0 && (
          <T variant="caption" tone="secondary">
            {running} running
          </T>
        )}
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} />
      </Tap>
      {expanded && (
        <ScrollView
          keyboardShouldPersistTaps="always"
          style={{ maxHeight: 240 }}
          contentContainerStyle={{ gap: 8, paddingBottom: 8 }}
        >
          {items.map((child) => (
            <Tap
              key={child.id}
              label={`Open ${child.title || "agent"}, ${childStatusWord(child)}`}
              onPress={() => router.push({ pathname: "/thread/[id]", params: { id: child.id } })}
              style={[
                styles.line,
                {
                  minHeight: 48,
                  borderRadius: 20,
                  backgroundColor: colors.surface,
                  paddingHorizontal: 12,
                  gap: 7,
                },
              ]}
            >
              <ProviderMark kind={child.provider.kind} size={15} />
              <View style={{ flex: 1, gap: 3 }}>
                <T variant="caption" numberOfLines={2}>
                  {child.title || "Agent"}
                </T>
                <T variant="caption" tone="secondary" numberOfLines={1}>
                  {childStatusWord(child)}
                </T>
                {child.delegation?.default_override && (
                  <T variant="caption" tone="muted" numberOfLines={2}>
                    {defaultOverrideText(child.delegation.default_override, app.providers)}
                  </T>
                )}
              </View>
              <Icon name="chevron.right" size={11} color={colors.muted} />
            </Tap>
          ))}
        </ScrollView>
      )}
    </View>
  );
}
