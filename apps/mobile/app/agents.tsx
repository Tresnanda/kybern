// The Agents sheet (ux-thread H2/H9): opened from the thread's Agents pill or a
// transcript's "N processes running" row. Held messages wait at the top of Agents. `/tasks` shows the same list full screen.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { AgentsList, useAgents, type AgentsSegment } from "../src/features/AgentsSheet";
import { useSandboxAgents, useStopAll } from "../src/features/SandboxAgents";
import { useApp, useThread } from "../src/state/runtime";
import { DonePill } from "../src/ui/glass";
import { Page } from "../src/ui/primitives";

export default function AgentsSheet() {
  const { threadId = "", segment: requested } = useLocalSearchParams<{ threadId: string; segment?: string }>();
  const app = useApp();
  const snapshot = useThread(threadId);
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  const model = useAgents(thread, snapshot.tasks, { live: true });
  const [segment, setSegment] = useState<AgentsSegment>(
    requested === "processes" || requested === "agents"
      ? requested
      : model.agents.length || !model.processes.length
        ? "agents"
        : "processes",
  );
  const boxed = useSandboxAgents(threadId, model.children);
  const { busy, stop } = useStopAll(threadId);
  return (
    <Page>
        {/* With agents in sandboxes the sheet is about them: what stops them all is in reach at the top. */}
        <Stack.Screen
          options={
            boxed
              ? {
                  title: "Agents",
                  headerLeft: () => <DonePill label="Close agents" title="Close" onPress={() => router.back()} />,
                  headerRight: () => <DonePill label="Stop all agents in sandboxes" title="Stop all" disabled={busy} onPress={stop} />,
                }
              : { title: "Agents & processes", headerLeft: undefined, headerRight: undefined }
          }
        />
        <AgentsList
          threadId={threadId}
          model={model}
          segment={segment}
          boxed={boxed}
          stopInHeader
          onSegment={setSegment}
          beforeOpen={() => router.back()}
          onAnswer={() => router.dismissTo({ pathname: "/thread/[id]", params: { id: threadId } })}
          onOpen={(row) => {
            // Close the sheet first so the destination is pushed on the stack, not under it.
            router.back();
            if ("thread" in row.target) router.push({ pathname: "/thread/[id]", params: { id: row.target.thread } });
            else router.push({ pathname: "/tasks", params: { threadId, taskId: row.target.task } });
          }}
        />
    </Page>
  );
}
