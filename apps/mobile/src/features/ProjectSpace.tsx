// The Coordinator's project space on the phone: the brief (read, or edited in place;
// the first character creates it), the setup note, memory notes, and the switch that
// gives every new thread in the project the brief, then the project's Coordinator settings
// and the space it lives in. Shown in the Project sheet.
import { router } from "expo-router";
import { memo, useMemo, useState } from "react";
import { View } from "react-native";
import {
  PROJECT_SPACE_COPY,
  notePreviewLine,
  projectSpaceNotes,
} from "../../../../packages/kybern-client/src/projectSpace";
import { useNotes } from "../state/notes";
import { noteTitle } from "../state/notesModel";
import type { NoteSummary, Thread } from "../state/protocol";
import { errorText, rpc, useApp } from "../state/runtime";
import { moveProjectToSpace, SPACE_COPY, useSpaces } from "../state/spaces";
import { relativeTime } from "../state/threadList";
import { useLists } from "../state/useLists";
import { useNoteSession } from "../state/useNoteSession";
import { MenuButton } from "../ui/ActionMenu";
import type { MenuItem } from "../ui/menuModel";
import { ErrorBanner, Icon, T, Tap, styles } from "../ui/primitives";
import { SpaceTile } from "../ui/SpaceTile";
import { showToast } from "../ui/Toast";
import { Toggle } from "../ui/Toggle";
import { useTheme } from "../ui/theme";
import { NoteView } from "./NoteView";
import { ProjectCoordinatorSection } from "./ProjectCoordinator";

/** Rows shown before "Show all in Notes", like the desktop dock. */
const MEMORY_LIMIT = 50;

/** A caption over a group, with an optional text action on the right. */
function SectionLabel({ title, action }: { title: string; action?: { title: string; label?: string; onPress: () => void } }) {
  return (
    <View style={[styles.spread, { minHeight: 44, paddingTop: 12 }]}>
      <T variant="caption" tone="secondary" accessibilityRole="header">
        {title}
      </T>
      {action ? (
        <Tap label={action.label ?? action.title} onPress={action.onPress} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
          <T variant="caption" tone="accent">
            {action.title}
          </T>
        </Tap>
      ) : null}
    </View>
  );
}

export function ProjectSpace({ projectId }: { projectId: string }) {
  const app = useApp();
  const { notes, loaded, unsupported, error } = useNotes();
  const { brief, setup, memory } = useMemo(() => projectSpaceNotes(notes, projectId), [notes, projectId]);
  const threads = app.threads;

  if (unsupported)
    return <T tone="secondary">This computer needs a newer Kybern to keep project notes. Update Kybern on the computer, then try again.</T>;
  if (!loaded) return error ? <ErrorBanner error={error} /> : <T tone="secondary">Loading project notes…</T>;
  return (
    <View>
      {/* Keyed by project only: once the brief is created, the same editor keeps going. */}
      <BriefSection key={projectId} projectId={projectId} briefId={brief?.id ?? null} />
      <SectionLabel title="Setup" />
      {setup ? (
        <NoteRow note={setup} threads={threads} />
      ) : (
        <T variant="caption" tone="muted">{PROJECT_SPACE_COPY.setupEmpty}</T>
      )}
      <SectionLabel
        title={memory.length ? `Memory · ${memory.length}` : "Memory"}
        action={{ title: "Show all", label: "Show all in Notes", onPress: () => router.push({ pathname: "/notes", params: { projectId } }) }}
      />
      {memory.length ? (
        memory.slice(0, MEMORY_LIMIT).map((note) => <NoteRow key={note.id} note={note} threads={threads} />)
      ) : (
        <T variant="caption" tone="muted">{PROJECT_SPACE_COPY.memoryEmpty}</T>
      )}
      <ProjectCoordinatorSection projectId={projectId} />
      <BriefSwitch projectId={projectId} />
      <SpaceRow projectId={projectId} />
    </View>
  );
}

/** The brief, read as Markdown; Edit turns it into the Markdown text in place. */
function BriefSection({ projectId, briefId }: { projectId: string; briefId: string | null }) {
  const { colors } = useTheme();
  // The target is fixed when the sheet opens: the brief by id, or a new one created on the first character.
  const [target] = useState(() => (briefId ? { kind: "id" as const, id: briefId } : { kind: "new" as const, projectId, role: "brief" as const }));
  const s = useNoteSession(target);
  const [editing, setEditing] = useState(false);
  const empty = !s.body.trim();
  const ready = s.loaded && !s.deleted;
  const setMode = (next: boolean) => {
    if (!next) void s.session.flush();
    setEditing(next);
  };
  return (
    <View>
      <SectionLabel
        title="Brief"
        action={ready ? { title: editing ? "Done" : empty ? "Write" : "Edit", onPress: () => setMode(!editing) } : undefined}
      />
      <View style={{ padding: 14, borderRadius: 16, backgroundColor: colors.raised, gap: 8 }}>
        {empty && !editing ? (
          <Tap label="Write the brief" onPress={() => setMode(true)} style={{ alignItems: "flex-start" }}>
            <T tone="secondary">{PROJECT_SPACE_COPY.briefEmpty}</T>
          </Tap>
        ) : (
          <NoteView
            s={s}
            editing={editing}
            showTitle={false}
            autoFocusBody={editing}
            maxEditorHeight={260}
            placeholder={PROJECT_SPACE_COPY.briefPlaceholder}
            emptyText={PROJECT_SPACE_COPY.briefEmpty}
            saveFailedText={PROJECT_SPACE_COPY.briefSaveFailed}
          />
        )}
      </View>
      <T variant="caption" tone="muted" style={{ marginTop: 8 }}>{PROJECT_SPACE_COPY.briefOwner}</T>
    </View>
  );
}

/** Who wrote a note: the agent thread's name, or you. */
function author(note: NoteSummary, threads: readonly Thread[]): string {
  if (!note.created_by_thread) return "You";
  const thread = threads.find((item) => item.id === note.created_by_thread);
  return thread?.coordinator_project_id ? "Coordinator" : thread?.title?.trim() || "An agent";
}

const NoteRow = memo(function NoteRow({ note, threads }: { note: NoteSummary; threads: readonly Thread[] }) {
  const title = noteTitle(note);
  const preview = notePreviewLine(note);
  return (
    <Tap label={`${title}, ${author(note, threads)}`} onPress={() => router.push({ pathname: "/note", params: { id: note.id } })} style={{ paddingVertical: 10, gap: 2 }}>
      <View style={[styles.spread, { gap: 8 }]}>
        <T variant="label" numberOfLines={1} style={{ flex: 1 }}>{title}</T>
        <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>{relativeTime(note.updated_at)}</T>
      </View>
      <T variant="caption" tone="secondary" numberOfLines={1}>
        {author(note, threads)}
        {preview ? ` · ${preview}` : ""}
      </T>
    </Tap>
  );
});

/** "Give every thread in this project the brief": `projects.update brief_in_all_threads`. */
function BriefSwitch({ projectId }: { projectId: string }) {
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const saved = lists.projects.find((project) => project.id === projectId)?.brief_in_all_threads ?? false;
  // Shown at once; `projects.changed` confirms it, a failure puts it back.
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const value = pending ?? saved;
  const change = (next: boolean) => {
    setPending(next);
    setError("");
    rpc("projects.update", { project_id: projectId, brief_in_all_threads: next })
      .catch((e) => setError(errorText(e, "change that setting")))
      .finally(() => setPending(null));
  };
  return (
    <View style={{ marginTop: 24, gap: 8 }}>
      <View style={[styles.line, { gap: 14, paddingVertical: 15 }]}>
        <View style={{ flex: 1, gap: 3 }}>
          <T variant="label">{PROJECT_SPACE_COPY.switchTitle}</T>
          <T variant="caption" tone="secondary">{PROJECT_SPACE_COPY.switchDetail}</T>
        </View>
        <Toggle value={value} onValueChange={change} disabled={pending !== null} accessibilityLabel={PROJECT_SPACE_COPY.switchTitle} />
      </View>
      <ErrorBanner error={error} />
    </View>
  );
}

/** Which space the project is in; Move picks another. Hidden on computers without spaces. */
function SpaceRow({ projectId }: { projectId: string }) {
  const { colors } = useTheme();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const spaces = useSpaces();
  const project = lists.projects.find((item) => item.id === projectId);
  const current = spaces.spaces.find((item) => item.id === project?.space_id);
  const [error, setError] = useState("");
  if (!project || !spaces.supported || !current) return null;
  const items: MenuItem[] = spaces.spaces.map((target) => ({
    title: target.name,
    checked: target.id === current.id,
    onPress: () => {
      if (target.id === current.id) return;
      setError("");
      void moveProjectToSpace(project.id, target.id)
        .then(() => showToast(SPACE_COPY.movedToast(project.name, target.name)))
        .catch(() => setError(SPACE_COPY.moveFailure(project.name)));
    },
  }));
  const row = (
    <View style={[styles.line, { gap: 14, paddingVertical: 15 }]}>
      <SpaceTile space={current} size={21} />
      <View style={{ flex: 1, gap: 3 }}>
        <T variant="label">{current.name}</T>
        <T variant="caption" tone="secondary">{current.is_default ? SPACE_COPY.defaultBadge : "Space"}</T>
      </View>
      {spaces.spaces.length > 1 ? (
        <View style={[styles.line, { gap: 6 }]}>
          <T variant="caption" tone="secondary">Move</T>
          <Icon name="chevron.up.chevron.down" size={11} color={colors.muted} />
        </View>
      ) : null}
    </View>
  );
  return (
    <View style={{ marginTop: 12 }}>
      <SectionLabel title="Space" />
      {spaces.spaces.length > 1 ? (
        <MenuButton items={items} title="Move to space" label={`${current.name}. Move ${project.name} to another space`} radius={0}>
          {row}
        </MenuButton>
      ) : (
        row
      )}
      <ErrorBanner error={error} />
    </View>
  );
}
