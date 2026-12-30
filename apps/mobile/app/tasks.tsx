// Agents & processes full screen (deep links, "/activity"), and one runtime task's
// activity page. The list is the Agents sheet's list.
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { runtimeTaskStatusWord } from "../../../packages/kybern-client/src/statusWords";
import { formatElapsed, formatTokenCount } from "../../../packages/kybern-client/src/subagents";
import { AgentsList, useAgents, type AgentsSegment } from "../src/features/AgentsSheet";
import { useSandboxAgents } from "../src/features/SandboxAgents";
import { TaskControls, TaskRow, taskTitle } from "../src/features/Tasks";
import { TranscriptBlock } from "../src/features/Transcript";
import { useApp, useThread, taskActive } from "../src/state/runtime";
import { Empty, T, Tap } from "../src/ui/primitives";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";

export default function Tasks() {
  const { threadId = "", taskId } = useLocalSearchParams<{
    threadId: string;
    taskId?: string;
  }>();
  const app = useApp();
  const snapshot = useThread(threadId);
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  // Delegated agents, subagents and processes in one list, the same one the Agents sheet shows.
  const model = useAgents(thread, snapshot.tasks, { live: !taskId, active: !taskId });
  const boxed = useSandboxAgents(threadId, model.children, !taskId);
  const [segment, setSegment] = useState<AgentsSegment>("agents");
  const task = snapshot.tasks.find((t) => t.id === taskId);
  const children = snapshot.tasks.filter((t) => t.parent_id === taskId);
  const activity = taskId
    ? (snapshot.taskActivity[taskId] ??
      snapshot.blocks.filter(
        (b) => b.kind === "tool" && b.call.id === task?.tool_call_id,
      ))
    : [];
  if (!taskId)
    return (
      <PageChrome title="Agents & processes">
        <ChromePage>
          <AgentsList
            threadId={threadId}
            model={model}
            segment={segment}
            boxed={boxed}
            onSegment={setSegment}
            onAnswer={() => router.dismissTo({ pathname: "/thread/[id]", params: { id: threadId } })}
          />
        </ChromePage>
      </PageChrome>
    );
  const duration =
    task?.stats.duration_ms != null
      ? formatElapsed(task.stats.duration_ms)
      : task?.completed_at
        ? formatElapsed(Date.parse(task.completed_at) - Date.parse(task.started_at))
        : null;
  return (
    <PageChrome title={task?.kind === "agent" ? "Agent activity" : "Task activity"}>
        <ChromePage>
          {!task ? (
            <Empty
              icon="terminal"
              title="This task is no longer reported"
              detail="Go back to the thread and open it again."
            />
          ) : (
            <View style={{ gap: 16 }}>
              <T
                variant={task.kind === "agent" ? "heading" : "code"}
                selectable
              >
                {taskTitle(task)}
              </T>
              <T variant="caption" tone="secondary">
                {[
                  runtimeTaskStatusWord(task.status, task.backgrounded),
                  task.model ? (task.effort ? `${task.model} · ${task.effort}` : task.model) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </T>
              {task.parent_id && (
                <Tap
                  label="Open parent agent"
                  onPress={() =>
                    router.push({
                      pathname: "/tasks",
                      params: { threadId, taskId: task.parent_id! },
                    })
                  }
                >
                  <T variant="label" tone="accent">
                    Open parent agent
                  </T>
                </Tap>
              )}
              {task.detail && <T selectable>{task.detail}</T>}
              <TaskControls task={task} />
              {(task.stats.token_count != null ||
                task.stats.tool_uses != null ||
                duration) && (
                <T
                  variant="caption"
                  tone="secondary"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {[
                    formatTokenCount(task.stats.token_count) ?? "",
                    task.stats.tool_uses != null
                      ? `${task.stats.tool_uses} tool uses`
                      : "",
                    duration ?? "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </T>
              )}
              {children.map((child) => (
                <TaskRow key={child.id} task={child} />
              ))}
              {activity.map((block) => (
                <TranscriptBlock
                  key={`${block.kind}:${block.id}`}
                  block={block}
                  threadId={threadId}
                />
              ))}
              {!activity.length && (
                <T variant="caption" tone="secondary">
                  {taskActive(task)
                    ? "Activity appears here as the agent reports it."
                    : "This agent didn't report separate activity for this task."}
                </T>
              )}
            </View>
          )}
        </ChromePage>
    </PageChrome>
  );
}
