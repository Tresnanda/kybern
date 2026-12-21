// Project components: the agent names a file, diff, commit, pull request, task, note, thread or terminal, and the phone
// draws a compact row that opens the app's own screen for it (`host.ts`). Tasks and notes read their live titles from
// the lists the app already keeps; the rest name what they point at.
import { router } from "expo-router";
import { View } from "react-native";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { useNote } from "../../state/notes";
import { useTask } from "../../state/tasks";
import { taskTitle } from "../../state/tasksModel";
import { Icon, T, Tap, type IconName } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { openUiTarget } from "../host";
import { useUi } from "./context";
import { num, str } from "./props";

function ProjectRow({ icon, title, detail, mono = false, onOpen, label }: { icon: IconName; title: string; detail?: string; mono?: boolean; onOpen?: () => void; label?: string }) {
  const { colors } = useTheme();
  const { interactive } = useUi();
  const body = (
    <>
      <Icon name={icon} size={18} color={colors.secondary} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant={mono ? "code" : "label"} numberOfLines={1} ellipsizeMode="middle">
          {title}
        </T>
        {detail ? (
          <T variant="footnote" tone="secondary" numberOfLines={1}>
            {detail}
          </T>
        ) : null}
      </View>
      {onOpen ? <Icon name="chevron.right" size={13} color={colors.muted} /> : null}
    </>
  );
  const frame = { flexDirection: "row" as const, alignItems: "center" as const, gap: 12, minHeight: 52, paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.md, borderWidth: 1, borderColor: colors.line };
  if (!onOpen) return <View style={frame}>{body}</View>;
  return (
    <Tap label={label ?? title} hint="Opens it" pressScale={0.98} disabled={!interactive} dimWhenDisabled={false} onPress={onOpen} style={frame}>
      {body}
    </Tap>
  );
}

function useOpen() {
  const { threadId } = useUi();
  return (target: Parameters<typeof openUiTarget>[1]) => openUiTarget(threadId, target);
}

export function File({ node }: { node: UiElement }) {
  const open = useOpen();
  const path = str(node.props, "path", "");
  const line = num(node.props, "line");
  const endLine = num(node.props, "endLine");
  const where = line ? (endLine && endLine > line ? `Lines ${line}–${endLine}` : `Line ${line}`) : undefined;
  return <ProjectRow icon="doc.text" title={path || "File"} mono detail={where} onOpen={path ? () => open({ kind: "file", path, ...(line ? { line } : {}) }) : undefined} />;
}

export function Diff({ node }: { node: UiElement }) {
  const open = useOpen();
  const path = str(node.props, "path");
  return <ProjectRow icon="arrow.triangle.swap" title={path ?? "Changes"} mono={!!path} detail={path ? "Changes" : "This thread's changes"} onOpen={() => open({ kind: "diff", ...(path ? { path } : {}) })} />;
}

export function Commit({ node }: { node: UiElement }) {
  const open = useOpen();
  const sha = str(node.props, "sha", "");
  const message = str(node.props, "message") ?? str(node.props, "title");
  return (
    <ProjectRow
      icon="smallcircle.filled.circle"
      title={message ?? `Commit ${sha.slice(0, 7)}`}
      detail={message ? sha.slice(0, 7) : "Tap to copy its id"}
      label={`Copy commit ${sha.slice(0, 7)}`}
      onOpen={sha ? () => open({ kind: "commit", sha }) : undefined}
    />
  );
}

export function Pr({ node }: { node: UiElement }) {
  const open = useOpen();
  const number = num(node.props, "number");
  const title = str(node.props, "title");
  return <ProjectRow icon="arrow.triangle.pull" title={title ?? (number ? `Pull request #${number}` : "Pull request")} detail={title && number ? `#${number}` : undefined} onOpen={number ? () => open({ kind: "pr", number }) : undefined} />;
}

export function Task({ node }: { node: UiElement }) {
  const open = useOpen();
  const id = str(node.props, "id", "");
  const task = useTask(id || undefined);
  return <ProjectRow icon="checklist" title={task ? taskTitle(task) : "Task"} detail={task?.key} onOpen={id ? () => open({ kind: "task", id }) : undefined} />;
}

export function Note({ node }: { node: UiElement }) {
  const open = useOpen();
  const id = str(node.props, "id", "");
  const note = useNote(id || undefined);
  return <ProjectRow icon="square.and.pencil" title={note?.title.trim() || "Note"} onOpen={id ? () => open({ kind: "note", id }) : undefined} />;
}

export function Thread({ node }: { node: UiElement }) {
  const open = useOpen();
  const id = str(node.props, "id", "");
  return <ProjectRow icon="text.bubble" title={str(node.props, "title") ?? "Conversation"} onOpen={id ? () => open({ kind: "thread", id }) : undefined} />;
}

export function Terminal({ node }: { node: UiElement }) {
  const { threadId } = useUi();
  const id = str(node.props, "id", "");
  return (
    <ProjectRow
      icon="terminal"
      title={str(node.props, "title") ?? "Terminal"}
      onOpen={threadId ? () => router.push({ pathname: "/workspace", params: { threadId, tab: "Terminal", ...(id ? { terminalId: id } : {}) } }) : undefined}
    />
  );
}
