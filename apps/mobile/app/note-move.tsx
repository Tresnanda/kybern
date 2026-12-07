import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { attempt } from "../src/features/noteActions";
import { moveNote, useNotes } from "../src/state/notes";
import { noteTitle } from "../src/state/notesModel";
import { isFreeChatProject } from "../src/state/protocol";
import { activeEnvironment } from "../src/state/runtime";
import { useLists } from "../src/state/useLists";
import { View } from "react-native";
import { Empty, Icon, Row, T } from "../src/ui/primitives";
import { FitSheet } from "../src/ui/glass/PageChrome";

/** Choose where a note lives: Global, or one of the computer's projects. */
export default function MoveNote() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { notes } = useNotes();
  const note = notes.find((n) => n.id === id);
  const [busy, setBusy] = useState(false);
  function choose(projectId: string | null) {
    if (!note || busy) return;
    setBusy(true);
    attempt(
      () => moveNote(note.id, projectId),
      () => router.back(),
    );
    // A failure shows an alert; let the reader pick again.
    setTimeout(() => setBusy(false), 600);
  }
  if (!note)
    return (
      <FitSheet title="Move note" doneLabel="Close">
        <Empty variant="inline" title="This note may have been deleted. Close this and try again." />
      </FitSheet>
    );
  const current = note.scope === "project" ? note.project_id : null;
  const check = <Icon name="checkmark" size={17} />;
  return (
    <FitSheet title="Move note" done="Cancel" doneLabel="Keep the note where it is">
      <T variant="footnote" tone="secondary" numberOfLines={2} style={{ marginBottom: 4 }}>
        Choose where “{noteTitle(note)}” lives.
      </T>
      <Row
        compact
        title="Global"
        detail={`On ${activeEnvironment()?.name ?? "your computer"}`}
        icon="doc.text"
        trailing={current === null ? check : <View />}
        onPress={current === null ? undefined : () => choose(null)}
      />
      {lists.projects.filter((p) => !isFreeChatProject(p.id)).map((p) => (
        <Row
          key={p.id}
          compact
          title={p.name}
          icon="folder"
          trailing={current === p.id ? check : <View />}
          onPress={current === p.id ? undefined : () => choose(p.id)}
        />
      ))}
    </FitSheet>
  );
}
