import type { AttachmentReference } from "../../../../packages/kybern-client/src/composerTokens";
import { agentCommandSkills, nativeCommandSpecs } from "../../../../packages/kybern-client/src/nativeCommands";
import { providerDisplayName } from "../../../../packages/kybern-client/src/types";
// The composer's completion panel. `/` lists actions, commands and skills; `$` skills;
// `@` threads, notes, tasks, files and plugins, with a filter at the top and typed
// prefixes (`@note:login`, `@task:ADE-12`, `@thread:`) as on the desktop (parity P2-6).
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { EdgeScroll } from "../ui/glass";
import { threadReferencePart } from "../../../../packages/kybern-client/src/threadReferences";
import { noteMentionPart, skillsFor, taskMentionPart } from "../../../../packages/kybern-client/src/userInput";
import { isChildThread } from "../../../../packages/kybern-client/src/subagents";
import { uniqueSkills } from "../../../../packages/kybern-client/src/skillSources";
import {
  capabilityPart,
  commandText,
  type ComposerTrigger,
} from "../state/capabilities";
import type {
  ContentPart,
  ProviderCommand,
  ProviderKind,
  SkillInfo,
} from "../state/protocol";
import { errorText, knownThread, rpc, useApp } from "../state/runtime";
import { useNotes } from "../state/notes";
import { useTasks } from "../state/tasks";
import type { IconName } from "../ui/icons";
import { Icon, T, Tap, styles } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import { useLists } from "../state/useLists";

type MentionFilter = "all" | "thread" | "note" | "task" | "file";
const PREFIXES: Record<string, Exclude<MentionFilter, "all"> | "plugin"> = {
  thread: "thread",
  threads: "thread",
  note: "note",
  notes: "note",
  task: "task",
  tasks: "task",
  file: "file",
  files: "file",
  plugin: "plugin",
  plugins: "plugin",
};
/** `note:login` → notes matching "login"; anything else searches every kind. */
function parseQuery(query: string) {
  const match = /^([a-z]+):/i.exec(query);
  const kind = match ? PREFIXES[match[1]!.toLowerCase()] : undefined;
  return kind ? { kind, term: query.slice(match![0].length) } : { kind: null, term: query };
}
const FILTERS: [MentionFilter, string][] = [
  ["all", "All"],
  ["thread", "Threads"],
  ["note", "Notes"],
  ["task", "Tasks"],
  ["file", "Files"],
];
/** Under All, a few of each kind; a filter shows its kind's full list. */
const PER_KIND = 3;
const LIMIT = 20;

type Row = {
  id: string;
  kind: "action" | "command" | "skill" | "plugin" | "thread" | "note" | "task" | "file" | "image" | "attachment";
  title: string;
  detail: string;
  part?: ContentPart;
  action?: string;
};
const ICONS: Record<Row["kind"], IconName> = {
  action: "command",
  command: "command",
  skill: "book",
  plugin: "puzzlepiece.extension",
  thread: "text.bubble",
  note: "square.and.pencil",
  task: "checklist",
  file: "doc.text",
  image: "photo",
  attachment: "paperclip",
};

export function ComposerSuggestions({
  trigger,
  projectId,
  provider,
  instance,
  threadId,
  commands,
  actions,
  attachments = [],
  onAction,
  onPick,
  onDismiss,
  onCatalog,
}: {
  trigger: ComposerTrigger;
  projectId: string;
  provider: ProviderKind;
  instance?: string;
  /** The thread being written in: it never suggests itself. */
  threadId?: string;
  commands: ProviderCommand[];
  actions: { name: string; description: string }[];
  /** This message's own attachments, mentioned as `@image1` / `@file1`: listed first under `@`. */
  attachments?: readonly AttachmentReference[];
  onAction: (name: string) => void;
  onPick: (part: ContentPart) => void;
  onDismiss: () => void;
  onCatalog: (skills: SkillInfo[]) => void;
}) {
  const { colors } = useTheme();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const notes = useNotes();
  const tasks = useTasks();
  const [filter, setFilter] = useState<MentionFilter>("all");
  const [skillsLoading, setSkillsLoading] = useState(true);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const mention = trigger.marker === "@";
  const parsed = mention ? parseQuery(trigger.query) : { kind: null, term: trigger.query };
  const kind = parsed.kind ?? (filter === "all" ? null : filter);
  useEffect(() => {
    let alive = true;
    setSkills([]);
    setSkillsLoading(true);
    if (!projectId) {
      setSkillsLoading(false);
      return;
    }
    void rpc("skills.list", { project_id: projectId, provider, instance })
      .then((r) => {
        if (alive) {
          const catalog = uniqueSkills(skillsFor(r.skills, !!threadId && !!knownThread(threadId)?.sandbox));
          setSkills(catalog.filter((s) => s.enabled));
          onCatalog(catalog);
          setSkillsLoading(false);
        }
      })
      .catch((e) => {
        if (alive) {
          setError(errorText(e, "find commands"));
          setSkillsLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [projectId, provider, instance, onCatalog]);
  const wantsFiles = mention && (kind === null || kind === "file");
  useEffect(() => {
    let alive = true;
    setFiles([]);
    setError("");
    setLoading(true);
    const timer = setTimeout(() => {
      if (!wantsFiles || !projectId) {
        setLoading(false);
        return;
      }
      void rpc("files.search", {
        project_id: projectId,
        // A sandbox thread's files are in its sandbox, not in the project's folder on the computer.
        ...(threadId && knownThread(threadId)?.sandbox ? { thread_id: threadId } : {}),
        query: parsed.term,
        limit: 30,
      })
        .then((r) => {
          if (alive) setFiles(r.files);
        })
        .catch((e) => {
          if (alive) setError(errorText(e, "find files"));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [projectId, threadId, wantsFiles, parsed.term]);
  const term = parsed.term.toLowerCase();
  const matches = (s: string) => s.toLowerCase().includes(term);
  const rows = useMemo(() => {
    const take = (list: Row[], k: Row["kind"]) =>
      list.slice(0, kind === null && mention ? PER_KIND : kind === k || !mention ? LIMIT : 0);
    if (!mention)
      return [
        ...(trigger.marker === "/"
          ? actions
              .filter((a) => matches(a.name + " " + a.description))
              .map((a): Row => ({ id: `action:${a.name}`, kind: "action", title: `/${a.name}`, detail: a.description, action: a.name }))
          : []),
        ...(trigger.marker === "/"
          ? nativeCommandSpecs(commands, provider)
              .filter((c) => matches(c.name + " " + c.description))
              .map((c): Row => ({
                id: `command:${c.name}`,
                kind: "command",
                title: c.label,
                detail: `${providerDisplayName(provider)} · ${c.description}`,
                part: { type: "text", text: commandText(c.invocation) },
              }))
          : []),
        // An ACP agent's own `$` commands are skills of its own.
        ...[...agentCommandSkills(commands, provider), ...skills]
          .filter((s) => s.scope !== "plugin" && matches(`${s.name} ${s.display_name ?? ""} ${s.description}`))
          .map((s): Row => ({ id: s.path, kind: "skill", title: s.display_name || s.name, detail: s.description || "Skill", part: capabilityPart(s) })),
      ];
    const threads: Row[] = app.threads
      .filter((t) => t.id !== threadId && t.status !== "archived" && !isChildThread(t) && matches(t.title))
      .map((t) => ({
        id: `thread:${t.id}`,
        kind: "thread",
        title: t.title || "Untitled thread",
        detail: lists.projects.find((p) => p.id === t.project_id)?.name ?? "Thread",
        part: threadReferencePart(t),
      }));
    const noteRows: Row[] = notes.notes
      .filter((n) => !n.deleted_at && (matches(n.title) || matches(n.preview)))
      .sort((a, b) => Number(b.project_id === projectId) - Number(a.project_id === projectId))
      .map((n) => ({
        id: `note:${n.id}`,
        kind: "note",
        title: n.title || "Untitled note",
        detail: n.preview.split("\n").find((line) => line.trim())?.trim() || "Note",
        part: noteMentionPart(n),
      }));
    const taskRows: Row[] = tasks.tasks
      .filter((t) => matches(`${t.key} ${t.title}`))
      .sort((a, b) => {
        const closed = (s: string) => Number(s === "done" || s === "canceled");
        return closed(a.status) - closed(b.status);
      })
      .map((t) => ({ id: `task:${t.id}`, kind: "task", title: t.title || "Untitled task", detail: t.key, part: taskMentionPart(t) }));
    const fileRows: Row[] = files.map((path) => ({ id: `file:${path}`, kind: "file", title: path, detail: "Project file", part: { type: "file_mention", path } }));
    const plugins: Row[] = skills
      .filter((s) => s.scope === "plugin" && matches(`${s.name} ${s.display_name ?? ""} ${s.description}`))
      .map((s) => ({ id: s.path, kind: "plugin", title: s.display_name || s.name, detail: "Plugin", part: capabilityPart(s) }));
    // What this message carries comes first, under All only: `@image1` puts it right where the text mentions it.
    const attached: Row[] =
      kind === null
        ? attachments
            .filter((a) => a.part.type === "attachment" && (matches(a.token.slice(1)) || matches(a.part.name)))
            .map((a) => ({
              id: `attachment:${a.token}`,
              kind: a.token.startsWith("@image") ? "image" : "attachment",
              title: a.token,
              detail: a.part.type === "attachment" ? a.part.name : "",
              part: { type: "text", text: a.token },
            }))
        : [];
    return [
      ...attached,
      ...take(threads, "thread"),
      ...take(noteRows, "note"),
      ...take(taskRows, "task"),
      ...take(fileRows, "file"),
      ...(kind === null || kind === ("plugin" as string) ? plugins.slice(0, kind === null ? PER_KIND : LIMIT) : []),
    ];
  }, [mention, trigger.marker, actions, attachments, commands, skills, files, app.threads, lists.projects, notes.notes, tasks.tasks, kind, term, threadId, projectId]);
  return (
    <View
      style={{
        backgroundColor: colors.surface,
        borderRadius: 22,
        padding: 8,
        boxShadow: "0 4px 24px #00000020",
        borderWidth: 1,
        borderColor: colors.line,
      }}
    >
      <View style={[styles.spread, { paddingStart: 10 }]}>
        {mention && !parsed.kind ? (
          <View accessibilityRole="tablist" accessibilityLabel="Mention" style={[styles.line, { gap: 14, flex: 1 }]}>
            {FILTERS.map(([value, label]) => (
              <Tap
                key={value}
                label={`Show ${label.toLowerCase()}`}
                selected={filter === value}
                hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
                onPress={() => setFilter(value)}
              >
                <T variant="caption" tone={filter === value ? "ink" : "secondary"} style={filter === value ? { fontWeight: "600" } : undefined}>
                  {label}
                </T>
              </Tap>
            ))}
          </View>
        ) : (
          <T variant="caption" tone="secondary">
            {mention ? `Mention a ${parsed.kind}` : trigger.marker === "/" ? "Commands & skills" : "Skills"}
          </T>
        )}
        <Tap label="Dismiss suggestions" hitSlop={14} onPress={onDismiss}>
          <Icon name="xmark" size={12} />
        </Tap>
      </View>
      {/* The rows dissolve under the header and at the panel's end instead of being cut there. */}
      <EdgeScroll keyboardShouldPersistTaps="always" style={{ maxHeight: 210 }}>
        {rows.map((row) => (
          <Tap
            key={row.id}
            label={`${row.action ? "Run" : "Add"} ${row.title}`}
            static
            onPress={() => (row.action ? onAction(row.action) : row.part && onPick(row.part))}
            style={[styles.line, { paddingHorizontal: 10, paddingVertical: 8 }]}
          >
            <Icon name={ICONS[row.kind]} size={17} />
            <View style={{ flex: 1 }}>
              <T variant="label" numberOfLines={2}>
                {row.title}
              </T>
              <T variant="caption" tone="secondary" numberOfLines={2}>
                {row.detail}
              </T>
            </View>
          </Tap>
        ))}
        {!rows.length && (
          <T variant="caption" tone="secondary" style={{ padding: 12 }}>
            {error ||
              (loading || skillsLoading
                ? "Loading suggestions…"
                : !projectId && wantsFiles
                  ? "Choose a project to find files and skills."
                  : "No matches. Try another name.")}
          </T>
        )}
      </EdgeScroll>
    </View>
  );
}
