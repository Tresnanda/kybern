import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { isGroupProject } from "../../../packages/kybern-client/src/groups";
import { setDraft, useDraft } from "../src/state/draft";
import { homeOf, shortPath } from "../src/state/projectList";
import { isFreeChatProject } from "../src/state/protocol";
import { currentClient } from "../src/state/runtime";
import { useSpaceProjects } from "../src/state/spaces";
import { Empty, Icon, Row } from "../src/ui/primitives";
import { SheetSearch } from "../src/ui/Search";
import { FitSheet } from "../src/ui/glass/PageChrome";

/** Past this many projects the sheet offers a search; a short list reads faster without one. */
const SEARCH_FROM = 6;

// Choose the project a new thread starts in (the active space's projects). A short
// sheet sized to its list: the title beside Done, a 36 pt search, 48–52 pt rows and
// "Add project" as one more row, so nothing leaves a gap under the header.
export default function ProjectPicker() {
  const projects = useSpaceProjects().filter((p) => !isFreeChatProject(p.id));
  const draft = useDraft();
  const [query, setQuery] = useState("");
  const home = homeOf(currentClient()?.info?.data_dir);
  const needle = query.trim().toLowerCase();
  const shown = projects.filter((p) => `${p.name} ${p.path}`.toLowerCase().includes(needle));
  return (
    <FitSheet title="Choose project" doneLabel="Close project picker">
      {projects.length >= SEARCH_FROM ? (
        <View style={{ marginBottom: 6 }}>
          <SheetSearch placeholder="Search projects" value={query} onChangeText={setQuery} />
        </View>
      ) : null}
      {shown.map((p) => (
        <Row
          key={p.id}
          compact
          title={p.name}
          detail={shortPath(p.path, home)}
          detailLines={1}
          icon={isGroupProject(p) ? "square.stack.3d.up" : "folder"}
          trailing={p.id === draft.projectId ? <Icon name="checkmark" size={17} /> : <View />}
          onPress={() => {
            setDraft({ projectId: p.id, baseBranch: "" });
            router.back();
          }}
        />
      ))}
      {!shown.length && needle ? (
        <Empty variant="inline" title={`No projects match “${query.trim()}”.`} />
      ) : null}
      <Row compact accent icon="plus" title="Add project" trailing={<View />} onPress={() => router.push("/add-project")} />
      {!projects.length ? (
        <Empty variant="inline" title="Add a folder on your computer to start a thread in it." />
      ) : null}
    </FitSheet>
  );
}
