import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { isGroupProject } from "../../../packages/kybern-client/src/groups";
import { setDraft, useDraft } from "../src/state/draft";
import { homeOf, shortPath } from "../src/state/projectList";
import { isFreeChatProject } from "../src/state/protocol";
import { currentClient } from "../src/state/runtime";
import { useSpaceProjects } from "../src/state/spaces";
import { Button, Empty, Field, Icon, Page, Row } from "../src/ui/primitives";
import { SheetChrome, SheetTitle } from "../src/features/PageChrome";

// Choose the project a new thread starts in (the active space's projects).
export default function ProjectPicker() {
  const projects = useSpaceProjects().filter((p) => !isFreeChatProject(p.id));
  const draft = useDraft();
  const [query, setQuery] = useState("");
  const home = homeOf(currentClient()?.info?.data_dir);
  const needle = query.trim().toLowerCase();
  const shown = projects.filter((p) => `${p.name} ${p.path}`.toLowerCase().includes(needle));
  return (
    <Page>
      <SheetChrome title="Choose project" doneLabel="Close project picker" />
      <SheetTitle title="Choose project" />
      <Field
        label="Search projects"
        placeholder="Name or folder"
        value={query}
        onChangeText={setQuery}
        autoCorrect={false}
      />
      <View style={{ marginVertical: 16 }}>
        <Button icon="plus" onPress={() => router.push("/add-project")}>
          Add project
        </Button>
      </View>
      {shown.map((p) => (
        <Row
          key={p.id}
          title={p.name}
          detail={shortPath(p.path, home)}
          detailLines={1}
          icon={isGroupProject(p) ? "square.stack.3d.up" : "folder"}
          trailing={p.id === draft.projectId ? <Icon name="checkmark" size={18} /> : undefined}
          onPress={() => {
            setDraft({ projectId: p.id, baseBranch: "" });
            router.back();
          }}
        />
      ))}
      {!shown.length && (
        <Empty
          icon="folder"
          title={needle ? "No matching projects" : "Add your first project"}
          detail="Choose a folder on your connected computer."
        />
      )}
    </Page>
  );
}
