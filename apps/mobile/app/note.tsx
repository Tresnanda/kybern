import { router, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { View } from "react-native";
import Animated from "react-native-reanimated";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NoteView } from "../src/features/NoteView";
import { ChromeInset, PageChrome, useChromeScroll } from "../src/features/PageChrome";
import { noteMenu } from "../src/features/noteActions";
import { noteMarkdown } from "../src/state/notesModel";
import type { NoteTarget } from "../src/state/noteSession";
import { useNoteSession } from "../src/state/useNoteSession";
import { activeEnvironment } from "../src/state/runtime";
import { Icon, styles, T, Tap } from "../src/ui/primitives";
import { useTheme } from "../src/ui/theme";
import { useLists } from "../src/state/useLists";

export default function NoteScreen() {
  const { id, new: fresh, projectId } = useLocalSearchParams<{
    id?: string;
    new?: string;
    projectId?: string;
  }>();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const target = useMemo<NoteTarget>(
    () => (id ? { kind: "id", id } : { kind: "new", projectId: projectId || null }),
    [id, projectId],
  );
  const s = useNoteSession(target);
  // A new note opens ready to type; a saved one opens ready to read.
  const [editing, setEditing] = useState(fresh === "1" && !id);
  const note = s.note;
  const thread = note?.scope === "thread";
  const projectName = (note?.project_id ?? projectId)
    ? lists.projects.find((p) => p.id === (note?.project_id ?? projectId))?.name
    : undefined;
  const where =
    note?.scope === "thread"
      ? `Thread note${projectName ? ` · ${projectName}` : ""}`
      : (note?.scope === "project" || (!note && projectId)) && projectName
        ? projectName
        : `Global note · on ${activeEnvironment()?.name ?? "your computer"}`;
  function setMode(next: boolean) {
    if (!next) void s.session.flush();
    setEditing(next);
  }
  const meta = (
    <View style={{ gap: 4, marginBottom: 12 }}>
      <T variant="caption" tone="muted">
        {where}
      </T>
      {thread && note?.thread_id && (
        <Tap
          label="Open thread"
          onPress={() =>
            router.push({
              pathname: "/thread/[id]",
              params: { id: note.thread_id! },
            })
          }
          style={[styles.line, { gap: 8 }]}
        >
          <Icon name="text.bubble" size={16} color={colors.accent} />
          <T variant="label" tone="accent">
            Open thread
          </T>
        </Tap>
      )}
    </View>
  );
  const content = {
    paddingHorizontal: 24,
    width: "100%" as const,
    maxWidth: 760,
    alignSelf: "center" as const,
  };
  return (
    <KeyboardAvoidingView
      behavior="padding"
      style={{ flex: 1, backgroundColor: colors.background }}
    >
      <PageChrome
        title={s.title.trim() || "Note"}
        titleAfter={48}
        actions={[
          {
            text: editing ? "Done" : "Edit",
            label: editing ? "Done editing" : "Edit note",
            prominent: editing,
            disabled: !s.loaded || s.deleted,
            onPress: () => setMode(!editing),
          },
          note && {
            icon: "ellipsis",
            label: "Note options",
            onPress: () =>
              noteMenu(
                { ...note, title: s.title || note.title, deleted_at: note.deleted_at },
                {
                  markdown: () => noteMarkdown(s.title, s.body),
                  afterDelete: () => router.back(),
                },
              ),
          },
        ]}
      >
      {editing && !s.deleted ? (
        <ChromeInset
          style={{
            ...content,
            paddingBottom: Math.max(insets.bottom, 16),
          }}
        >
          {meta}
          <NoteView s={s} editing showTitle fill autoFocusBody={fresh === "1"} />
        </ChromeInset>
      ) : (
        <NoteScroll contentStyle={{ ...content, paddingBottom: insets.bottom + 40 }}>
          {meta}
          <NoteView s={s} editing={false} showTitle />
        </NoteScroll>
      )}
      </PageChrome>
    </KeyboardAvoidingView>
  );
}

/** The read view scrolls under the chrome; its own title fades into the header. */
function NoteScroll({ contentStyle, children }: { contentStyle: object; children: React.ReactNode }) {
  const chrome = useChromeScroll();
  return (
    <Animated.ScrollView
      {...chrome.scrollProps}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[contentStyle, { paddingTop: chrome.contentTop - 8 }]}
    >
      {children}
    </Animated.ScrollView>
  );
}
