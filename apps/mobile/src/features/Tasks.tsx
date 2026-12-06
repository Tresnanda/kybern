import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import type { RuntimeTask } from "../state/protocol";
import {
  loadThread,
  problemFor,
  rpc,
  taskActive,
  useApp,
} from "../state/runtime";
import { Button, ErrorBanner, Icon, T, Tap, styles } from "../ui/primitives";
import type { ErrorValue } from "../ui/Problem";
import { useTheme } from "../ui/theme";
import { workDuration } from "../state/turnRows";
import { displayCommand } from "../../../../packages/kybern-client/src/displayCommand";
import { runtimeTaskStatusWord } from "../../../../packages/kybern-client/src/statusWords";

/** "1m 04s", "12s": how long a task ran, or has been running. */
export function taskElapsed(task: RuntimeTask) {
  const start = Date.parse(task.started_at);
  const end = task.completed_at ? Date.parse(task.completed_at) : Date.now();
  const ms = task.stats.duration_ms ?? (Number.isNaN(start) ? null : end - start);
  return ms == null ? "" : workDuration(ms);
}

/** An agent's own title; a process's command without the wrapper noise (rtk, leading cd, | tail). */
export const taskTitle = (task: RuntimeTask) =>
  task.kind === "agent" ? task.title : displayCommand(task.title).text;

export function TaskRow({ task }: { task: RuntimeTask }) {
  const { colors } = useTheme();
  const title = taskTitle(task);
  const word = runtimeTaskStatusWord(task.status, task.backgrounded);
  return (
    <Tap
      label={`${title}, ${word}. Open activity`}
      onPress={() =>
        router.push({
          pathname: "/tasks",
          params: { threadId: task.thread_id, taskId: task.id },
        })
      }
      style={[styles.line, { paddingVertical: 10 }]}
    >
      <Icon
        name={
          task.kind === "agent"
            ? "person.crop.circle"
            : task.kind === "monitor"
              ? "waveform.path"
              : "terminal"
        }
        size={19}
        color={
          task.status === "failed"
            ? colors.negative
            : taskActive(task)
              ? colors.accent
              : colors.secondary
        }
      />
      <View style={{ flex: 1 }}>
        <T variant={task.kind === "agent" ? "label" : "code"} numberOfLines={1}>
          {title}
        </T>
        <T
          variant="caption"
          tone={task.status === "failed" ? "negative" : "secondary"}
          numberOfLines={1}
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {[
            word,
            taskElapsed(task),
            task.model,
            task.stats.token_count != null
              ? `${task.stats.token_count.toLocaleString()} tokens`
              : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </T>
      </View>
      <Icon name="chevron.right" size={10} />
    </Tap>
  );
}
export function TaskControls({ task }: { task: RuntimeTask }) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorValue>(null);
  async function control(method: "tasks.stop" | "tasks.background") {
    setBusy(true);
    setError(null);
    try {
      await rpc(method, { thread_id: task.thread_id, task_id: task.id });
      await loadThread(task.thread_id);
    } catch (e) {
      setError(problemFor(e, task.kind === "agent" ? "stop that agent" : "stop that task"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 8 }}>
      <ErrorBanner error={error} />
      {taskActive(task) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          {task.capabilities.background && !task.backgrounded && (
            <Button
              role="tinted"
              busy={busy}
              disabled={app.status !== "open"}
              onPress={() => void control("tasks.background")}
            >
              Run in background
            </Button>
          )}
          {task.capabilities.stop && (
            <Button
              role="tinted"
              busy={busy}
              disabled={app.status !== "open"}
              onPress={() => void control("tasks.stop")}
            >
              {task.kind === "agent" ? "Stop agent" : "Stop task"}
            </Button>
          )}
        </View>
      )}
    </View>
  );
}
