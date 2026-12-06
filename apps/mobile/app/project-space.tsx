import { useLocalSearchParams } from "expo-router";
import { ScrollView } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ProjectSpace } from "../src/features/ProjectSpace";
import { useLists } from "../src/state/useLists";
import { Empty } from "../src/ui/primitives";
import { useTheme } from "../src/ui/theme";
import { SheetChrome, SheetTitle } from "../src/ui/glass/PageChrome";

/** The Coordinator's Project sheet: brief, setup, memory, Coordinator settings and the brief switch. */
export default function ProjectSpaceScreen() {
  const { projectId } = useLocalSearchParams<{ projectId?: string }>();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const project = lists.projects.find((item) => item.id === projectId);
  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: colors.background }}>
      <SheetChrome title={project?.name ?? "Project"} doneLabel="Close project" />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 28, width: "100%", maxWidth: 760, alignSelf: "center" }}
      >
        <SheetTitle title={project?.name ?? "Project"} />
        {projectId && project ? (
          <ProjectSpace projectId={projectId} />
        ) : (
          <Empty icon="folder" title="Project not found" detail="It may have been removed. Close this and open the Coordinator again." />
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
