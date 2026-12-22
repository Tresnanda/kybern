// Project components: the agent names a file, diff, commit, pull request, task, note, thread or terminal, and the phone
// fills it in from the daemon (`reads.ts`) and opens the app's own screen for it (`host.ts`).
//
//   ┌──────────────────────────────────────────────┐
//   │ [▤] worker.ts                      +64 −38 › │  one grouped list, however many there are
//   │     src/upload                                │
//   │     The worker now owns the backoff.          │  a list item's note stays inside its own row
//   │ ─────────────────────────────────────────────│
//   │ [▤] client.ts                              › │
//   │     src/http · line 88                        │
//   │     88  if (res.ok) return res                │  the lines a File or a Diff names, or a terminal's tail
//   └──────────────────────────────────────────────┘
//
// A row is drawn from its first frame with what the agent wrote; the title and detail the daemon knows take their
// place. A read that failed says so in the detail line in the shared problem words, and the row still opens.
import { router } from "expo-router";
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { resolvePrStateKind, type PrStateKind } from "../../../../../packages/kybern-client/src/pullRequests";
import type { FileChange } from "../../../../../packages/kybern-client/src/types.ts";
import { useNote } from "../../state/notes";
import { useApp } from "../../state/runtime";
import { ownerMachine } from "../../state/machineRequests";
import { runtimeStatus, threadStatus } from "../../state/status";
import { useTask } from "../../state/tasks";
import { STATUS_LABEL, taskTitle } from "../../state/tasksModel";
import { relativeTime } from "../../state/threadList";
import { Icon, T, type IconName } from "../../ui/primitives";
import { StatusGlyph } from "../../ui/TaskGlyphs";
import { useTheme } from "../../ui/theme";
import { openUiTarget, threadProject } from "../host";
import { CodeLines, patchLines, type CodeLine } from "./code";
import { Body, GAP, inkColor, useLines, useUi, useWidth, Width } from "./context";
import { fileLabel } from "./metrics";
import { Arrive, Column } from "./Node";
import { num, str } from "./props";
import { useProjectRead } from "./reads";
import { GroupLine, GroupSurface, LEAD, LEAD_GAP, PressRow, TARGET, useRowPad } from "./surface";

const TEXT = LEAD + LEAD_GAP;

/** Rows next to each other are one list; `notes` (a list item's own words) sit inside their row. */
export function ProjectList({ nodes, notes }: { nodes: readonly UiElement[]; notes?: readonly (readonly UiNode[])[] }) {
  return (
    <GroupSurface>
      {nodes.map((node, i) => {
        const Component = ROWS[node.type]!;
        const note = notes?.[i];
        return (
          <Arrive key={node.id} id={i === 0 ? "" : node.id}>
            {i > 0 ? <GroupLine /> : null}
            <Component node={node} />
            {note?.length ? <Remark nodes={note} /> : null}
          </Arrive>
        );
      })}
    </GroupSurface>
  );
}

/** A list item's own words, under its row's title. */
function Remark({ nodes }: { nodes: readonly UiNode[] }) {
  const width = useWidth();
  const pad = useRowPad();
  return (
    <View style={{ paddingStart: pad + TEXT, paddingEnd: pad, paddingBottom: 14, marginTop: -2 }}>
      <Width value={width - TEXT - pad * 2}>
        <Body value="callout">
          <Column nodes={nodes} gap={GAP.sm} />
        </Body>
      </Width>
    </View>
  );
}

function ProjectRow({ icon, lead, title, detail, problem, trailing, onPress, action = "open", spoken, children }: { icon: IconName; lead?: ReactNode; title: string; detail?: string; problem?: string; trailing?: ReactNode; onPress?: () => void; action?: "open" | "copy"; spoken?: string; children?: ReactNode }) {
  const { colors } = useTheme();
  const { interactive } = useUi();
  const pad = useRowPad();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const under = problem ?? detail;
  return (
    <View>
      <PressRow
        accessibilityRole={onPress ? "button" : undefined}
        accessibilityLabel={spoken ?? [title, under].filter(Boolean).join(", ")}
        accessibilityHint={onPress ? (action === "copy" ? "Copies its ID" : "Opens it") : undefined}
        disabled={!interactive || !onPress}
        onPress={() => {
          onPress?.();
          if (action === "copy") setCopied(true);
        }}
        style={{ flexDirection: "row", alignItems: "center", gap: LEAD_GAP, minHeight: Math.max(TARGET, 56), paddingHorizontal: pad, paddingVertical: 9 }}
      >
        <View style={{ width: LEAD, alignItems: "center" }}>{lead ?? <Icon name={icon} size={20} color={colors.secondary} />}</View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="label" numberOfLines={2}>
            {title}
          </T>
          {under ? (
            <T variant="footnote" tone="secondary" numberOfLines={3} style={{ fontVariant: ["tabular-nums"] }}>
              {under}
            </T>
          ) : null}
        </View>
        {trailing}
        {onPress ? <Icon name={action === "copy" ? (copied ? "checkmark" : "doc.on.doc") : "chevron.right"} size={action === "copy" ? 17 : 13} color={copied ? colors.accent : colors.muted} /> : null}
      </PressRow>
      {children}
    </View>
  );
}

function DiffStat({ add, del }: { add: number; del: number }) {
  const { colors, dark } = useTheme();
  if (!add && !del) return null;
  const text = { fontVariant: ["tabular-nums" as const], fontWeight: "500" as const };
  return (
    <View accessible accessibilityLabel={`${add} added, ${del} removed`} style={{ flexDirection: "row", gap: 6, flexShrink: 0 }}>
      {add ? <T variant="footnote" style={[text, { color: inkColor(colors, "success", dark) }]}>{`+${add.toLocaleString("en-US")}`}</T> : null}
      {del ? <T variant="footnote" style={[text, { color: inkColor(colors, "danger", dark) }]}>{`−${del.toLocaleString("en-US")}`}</T> : null}
    </View>
  );
}

/** A phone shows enough to recognise the place; the row opens the rest. */
const EXCERPT = 8;

/** Code under a row, set off by a hairline and as wide as the list. */
function Excerpt(props: { lines: readonly CodeLine[]; language: string; more?: number }) {
  const { hair } = useLines();
  return (
    <View style={{ borderTopWidth: 1, borderColor: hair, paddingTop: 8, paddingBottom: 12 }}>
      <CodeLines {...props} pad={useRowPad()} />
    </View>
  );
}

function useOpen() {
  const { threadId } = useUi();
  return { threadId, open: (target: Parameters<typeof openUiTarget>[1]) => openUiTarget(threadId, target, true) };
}
const extension = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
const short = (sha: string) => (/^[0-9a-f]{8,}$/i.test(sha) ? sha.slice(0, 7) : sha);
const filesChanged = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "file" : "files"} changed`;
/** A path as a phone reads it: the name, then where it is. */
function splitPath(path: string) {
  const at = path.replace(/\/+$/, "").lastIndexOf("/");
  return at < 0 ? { name: path, folder: "" } : { name: path.slice(at + 1), folder: path.slice(0, at) };
}

const File = memo(function File({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen();
  const path = str(node.props, "path", "");
  const line = num(node.props, "line");
  const endLine = num(node.props, "endLine");
  // Only a place in the file is worth its first lines on a phone; a whole file is its name.
  const read = useProjectRead(path && line && threadId ? `file:${threadId}:${path}` : null, threadId, "read the file", (call) => call("threads.files.read", { thread_id: threadId!, path, max_bytes: 256 * 1024 }));
  const { name, folder } = splitPath(path);
  const where = line ? (endLine && endLine > line ? `lines ${line}–${endLine}` : `line ${line}`) : "";
  const excerpt = useMemo(() => {
    if (!line || !read.value || read.value.binary) return null;
    const all = read.value.content.split("\n");
    const last = Math.min(all.length, endLine && endLine > line ? endLine : line);
    if (line > all.length) return null;
    const shown = all.slice(line - 1, Math.min(last, line - 1 + EXCERPT));
    return { lines: shown.map((text, i): CodeLine => ({ text: text.replace(/\t/g, "  "), number: line + i })), more: last - (line - 1) - shown.length };
  }, [read.value, line, endLine]);
  return (
    <ProjectRow icon="doc.text" title={name || "File"} detail={[folder, where].filter(Boolean).join(" · ") || undefined} problem={read.problem && [folder, read.problem].filter(Boolean).join(" · ")} onPress={path ? () => open({ kind: "file", path, ...(line ? { line } : {}) }) : undefined}>
      {excerpt && excerpt.lines.some((l) => l.text.trim()) ? <Excerpt lines={excerpt.lines} language={extension(path)} more={excerpt.more} /> : null}
    </ProjectRow>
  );
});

/** A cell's text is this high; the row's own padding makes up the rest of the target. */
const CELL_LINE = 21;

/** A file alone in a table cell: its path as a link in the cell's own text. What a column has no room for goes from the
 *  start, since the name is at the end. It reads nothing; the file opens on a tap. */
export function FileLink({ node, strong }: { node: UiElement; strong: boolean }) {
  const { colors } = useTheme();
  const { interactive } = useUi();
  const { open } = useOpen();
  const path = str(node.props, "path", "").trim();
  const line = num(node.props, "line");
  const text = fileLabel(node);
  return (
    <View style={{ marginVertical: (CELL_LINE - TARGET) / 2, minWidth: 0 }}>
      <PressRow bleed={6} accessibilityRole="link" accessibilityLabel={text} accessibilityHint="Opens the file" disabled={!interactive} onPress={() => open({ kind: "file", path, ...(line ? { line } : {}) })} style={{ minHeight: TARGET, justifyContent: "center" }}>
        <T variant="subhead" numberOfLines={1} ellipsizeMode="head" style={{ color: colors.accent, fontWeight: strong ? "500" : "400" }}>
          {/* Android cuts a head-ellipsised line a hair too wide: the thin space loses its edge, not the last letter. */}
          {`${text}\u2009`}
        </T>
      </PressRow>
    </View>
  );
}

const PATCH_LINES = 12;

const Diff = memo(function Diff({ node }: { node: UiElement }) {
  return str(node.props, "base") ? <CommitRange node={node} /> : <WorktreeDiff node={node} />;
});

const WorktreeDiff = memo(function WorktreeDiff({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen();
  const path = str(node.props, "path");
  const read = useProjectRead(threadId ? `diff:${threadId}:${path ?? "*"}` : null, threadId, "read the changes", (call) => call("threads.diff", { thread_id: threadId!, include_patch: !!path, ...(path ? { path } : {}) }), { again: true });
  return <DiffRow path={path} read={read.value ? { files: read.value.files, total: read.value.files.length, patch: read.value.patch } : undefined} problem={read.problem} fallback="This thread's changes" onPress={() => open({ kind: "diff", ...(path ? { path } : {}) })} />;
});

/** `base..head` (head: the thread's HEAD). The app has no view of a range, so its files and patch are the content. */
const CommitRange = memo(function CommitRange({ node }: { node: UiElement }) {
  const { threadId } = useOpen();
  const base = str(node.props, "base", "");
  const head = str(node.props, "head");
  const path = str(node.props, "path");
  const read = useProjectRead(threadId ? `compare:${threadId}:${base}..${head ?? "HEAD"}:${path ?? "*"}` : null, threadId, "compare the commits", (call) =>
    call("threads.compare", { thread_id: threadId!, base, ...(head ? { head } : {}), ...(path ? { path } : {}) }),
  );
  const range = read.value;
  return <DiffRow path={path} span={`${short(range?.base ?? base)}..${short(range?.head ?? head ?? "HEAD")}`} read={range ? { files: range.files, total: range.total_files, patch: range.patch } : undefined} problem={read.problem} fallback="Changes" />;
});

function DiffRow({ path, span, read, problem, fallback, onPress }: { path?: string; span?: string; read?: { files: readonly FileChange[]; total: number; patch: string }; problem?: string; fallback: string; onPress?: () => void }) {
  const files = read?.files ?? [];
  const add = files.reduce((sum, f) => sum + f.additions, 0);
  const del = files.reduce((sum, f) => sum + f.deletions, 0);
  const patch = useMemo(() => (path && read?.patch ? patchLines(read.patch) : []), [path, read?.patch]);
  const place = path ? splitPath(path) : null;
  const title = place ? place.name : read ? (read.total ? filesChanged(read.total) : "No changes") : fallback;
  return (
    <ProjectRow icon="pencil" title={title} detail={[place?.folder, span, place && read && !files.length ? "No changes" : ""].filter(Boolean).join(" · ") || undefined} problem={problem} trailing={<DiffStat add={add} del={del} />} onPress={onPress}>
      {patch.length ? <Excerpt lines={patch.slice(0, PATCH_LINES)} language={extension(path!)} more={patch.length - PATCH_LINES} /> : null}
      {!path && files.length ? <FileList files={files} total={read!.total} /> : null}
    </ProjectRow>
  );
}

/** The first files with their counts, then how many more. */
function FileList({ files, total }: { files: readonly FileChange[]; total: number }) {
  const pad = useRowPad();
  const shown = files.slice(0, 4);
  return (
    <View style={{ paddingStart: pad + TEXT, paddingEnd: pad, paddingBottom: 12, gap: 4 }}>
      {shown.map((f) => (
        <View key={f.path} style={{ flexDirection: "row", alignItems: "center", gap: GAP.md }}>
          <T variant="code" tone="secondary" numberOfLines={1} ellipsizeMode="head" style={{ flex: 1 }}>
            {f.path}
          </T>
          <DiffStat add={f.additions} del={f.deletions} />
        </View>
      ))}
      {total > shown.length ? (
        <T variant="footnote" tone="secondary">
          {`${(total - shown.length).toLocaleString("en-US")} more`}
        </T>
      ) : null}
    </View>
  );
}

/** A commit's subject, then its short ID, author and age. The app has no commit view: the row copies the full ID. */
const Commit = memo(function Commit({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen();
  const sha = str(node.props, "sha", "").trim();
  const read = useProjectRead(sha && threadId ? `commit:${threadId}:${sha}` : null, threadId, "read the commit", (call) => call("threads.commit", { thread_id: threadId!, sha }));
  const commit = read.value;
  const detail = commit ? [short(commit.sha), commit.author, commit.date ? relativeTime(commit.date) : ""].filter(Boolean).join(" · ") : undefined;
  return (
    <ProjectRow
      icon="smallcircle.filled.circle"
      title={commit?.subject || `Commit ${short(sha)}`}
      detail={detail}
      problem={read.problem}
      trailing={commit ? <DiffStat add={commit.additions} del={commit.deletions} /> : undefined}
      action="copy"
      onPress={sha ? () => open({ kind: "commit", sha: commit?.sha ?? sha }) : undefined}
    />
  );
});

const PR_WORD: Record<PrStateKind, string> = { open: "Open", draft: "Draft", conflicts: "Conflicts", merged: "Merged", closed: "Closed" };

const Pr = memo(function Pr({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const { threadId, open } = useOpen();
  const number = num(node.props, "number");
  const projectId = threadProject(threadId);
  const read = useProjectRead(number && projectId ? `pr:${projectId}:${number}` : null, threadId, "read the pull request", (call) => call("github.pr.detail", { project_id: projectId!, number: number! }), { pr: true });
  const pr = read.value?.pull_request;
  const kind = pr ? resolvePrStateKind(pr, read.value?.merge_state_status) : null;
  const tint = kind === "open" ? inkColor(colors, "success", dark) : kind === "merged" ? colors.accent : kind === "closed" || kind === "conflicts" ? inkColor(colors, "danger", dark) : colors.secondary;
  return (
    <ProjectRow
      icon="arrow.triangle.pull"
      lead={<Icon name="arrow.triangle.pull" size={20} color={tint} />}
      title={pr?.title ?? `Pull request #${number ?? ""}`}
      detail={pr ? [`#${pr.number}`, PR_WORD[kind!], pr.head].filter(Boolean).join(" · ") : undefined}
      problem={read.problem}
      onPress={number ? () => open({ kind: "pr", number }) : undefined}
    />
  );
});

const Task = memo(function Task({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen();
  const id = str(node.props, "id", "");
  // The phone's own list is live; a task it does not list (another machine's, an old one) is read once.
  const listed = useTask(id || undefined);
  const read = useProjectRead(id && threadId && !listed ? `task:${id}` : null, threadId, "read the task", (call) => call("tasks.items.get", /^[A-Z][A-Z0-9]*-\d+$/.test(id) ? { key: id } : { id }));
  const task = listed ?? read.value?.task ?? undefined;
  const missing = !task && read.value ? "This task no longer exists" : undefined;
  return (
    <ProjectRow
      icon="checklist"
      lead={task ? <StatusGlyph status={task.status} size={18} /> : undefined}
      title={task ? taskTitle(task) : /^[A-Z][A-Z0-9]*-\d+$/.test(id) ? id : "Task"}
      detail={task ? `${task.key} · ${STATUS_LABEL[task.status]}` : missing}
      problem={read.problem}
      onPress={id && !missing ? () => open({ kind: "task", id: task?.id ?? id }) : undefined}
    />
  );
});

const Note = memo(function Note({ node }: { node: UiElement }) {
  const { threadId, open } = useOpen();
  const id = str(node.props, "id", "");
  const listed = useNote(id || undefined);
  const read = useProjectRead(id && threadId && !listed ? `note:${id}` : null, threadId, "read the note", (call) => call("notes.get", { id }));
  const note = listed ?? read.value?.note ?? undefined;
  const missing = !note && read.value ? "This note no longer exists" : undefined;
  return (
    <ProjectRow
      icon="square.and.pencil"
      title={note ? note.title.trim() || "Untitled note" : "Note"}
      detail={note?.updated_at ? `Edited ${relativeTime(note.updated_at).toLowerCase()}${/^now$/i.test(relativeTime(note.updated_at)) ? "" : " ago"}` : missing}
      problem={read.problem}
      onPress={id && !missing ? () => open({ kind: "note", id }) : undefined}
    />
  );
});

const Thread = memo(function Thread({ node }: { node: UiElement }) {
  const { open } = useOpen();
  const id = str(node.props, "id", "");
  const thread = useApp().threads.find((t) => t.id === id);
  const status = thread ? threadStatus(thread.status) : null;
  return (
    <ProjectRow
      icon="text.bubble"
      title={thread?.title || "Conversation"}
      detail={status ? [status.word, thread?.updated_at ? relativeTime(thread.updated_at) : ""].filter(Boolean).join(" · ") : undefined}
      onPress={id ? () => open({ kind: "thread", id }) : undefined}
    />
  );
});

/** A terminal's title and state, and its last lines. */
const Terminal = memo(function Terminal({ node }: { node: UiElement }) {
  const { threadId } = useOpen();
  const id = str(node.props, "id", "");
  const asked = Math.round(num(node.props, "lines") ?? 20);
  const read = useProjectRead(id && threadId ? `tail:${threadId}:${id}:${asked}` : null, threadId, "read the terminal", (call) => call("terminals.tail", { terminal_id: id, lines: asked }, ownerMachine({ threadId: threadId! })), { again: true });
  const info = read.value?.terminal;
  const tail = useMemo(() => {
    const lines = (read.value?.lines ?? []).map((l) => l.replace(/\t/g, "  ").trimEnd());
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return lines.slice(-Math.min(asked, EXCERPT + 2));
  }, [read.value, asked]);
  const status = info ? (info.alive ? runtimeStatus("running").word : info.exit_code ? `Exited with code ${info.exit_code}` : "Finished") : undefined;
  return (
    <ProjectRow
      icon="terminal"
      title={info?.title || "Terminal"}
      detail={status}
      problem={read.problem}
      onPress={threadId ? () => router.push({ pathname: "/workspace", params: { threadId, tab: "Terminal", ...(id ? { terminalId: id } : {}) } }) : undefined}
    >
      {tail.some((l) => l.trim()) ? <Excerpt lines={tail.map((text) => ({ text }))} language="" /> : null}
    </ProjectRow>
  );
});

const ROWS: Record<string, React.ComponentType<{ node: UiElement }>> = { File, Diff, Commit, Pr, Task, Note, Thread, Terminal };

/** One project row on its own is a list of one. */
export const Project = ({ node }: { node: UiElement }) => <ProjectList nodes={[node]} />;
