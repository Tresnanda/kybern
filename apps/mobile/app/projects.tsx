import { router } from "expo-router";
import { useMemo, useState } from "react";
import { View } from "react-native";
import { groupRowLabel, isGroupProject } from "../../../packages/kybern-client/src/groups";
import { RepoBadge } from "../src/features/GroupRepositories";
import { projectMenuItems } from "../src/features/projectActions";
import { SpaceSwitcher } from "../src/features/Spaces";
import { setProjectOrder, useListState } from "../src/state/listState";
import { homeOf, shortPath } from "../src/state/projectList";
import { isFreeChatProject, type Project } from "../src/state/protocol";
import { currentClient, useApp } from "../src/state/runtime";
import { currentSpaceId, SPACE_COPY, useSpaceProjects, useSpaces } from "../src/state/spaces";
import { moveInOrder, orderProjects } from "../src/state/threadList";
import { ContextMenu } from "../src/ui/ActionMenu";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner, Icon, T, Tap } from "../src/ui/primitives";
import { useTheme } from "../src/ui/theme";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";

/** A project row: tap opens the project, touch and hold offers reorder, move, rename and remove. */
function ProjectRow({ project, detail, menu }: { project: Project; detail: string; menu: readonly MenuItem[] }) {
  const { colors } = useTheme();
  const group = isGroupProject(project);
  const members = project.members?.length ?? 0;
  return (
    <ContextMenu items={menu} title={project.name}>
      {({ onLongPress }) => (
        <Tap
          label={group ? groupRowLabel(project.name, members) : project.name}
          hint="Touch and hold for more"
          onPress={() => router.push({ pathname: "/project", params: { id: project.id } })}
          onLongPress={onLongPress}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 15 }}>
            <Icon name={group ? "square.stack.3d.up" : "folder"} color={colors.secondary} />
            <View style={{ flex: 1, gap: 3 }}>
              <T variant="label">{project.name}</T>
              <T variant="caption" tone="secondary" numberOfLines={1} ellipsizeMode="middle">
                {detail}
              </T>
            </View>
            {group ? <RepoBadge count={members} /> : null}
            <Icon name="chevron.right" size={13} color={colors.muted} />
          </View>
        </Tap>
      )}
    </ContextMenu>
  );
}

// Projects of the active space (every project with All spaces), in the reader's order. Tap for the project
// page; touch and hold to reorder, move to another space, rename or remove.
export default function Projects() {
  const app = useApp();
  const list = useListState();
  const spaces = useSpaces();
  const projects = useSpaceProjects();
  const [error, setError] = useState("");
  const home = homeOf(currentClient()?.info?.data_dir);
  const recent = useMemo(() => {
    const at: Record<string, string> = {};
    for (const t of app.threads) if ((at[t.project_id] ?? "") < t.updated_at) at[t.project_id] = t.updated_at;
    return at;
  }, [app.threads]);
  const ordered = useMemo(
    () => orderProjects(projects.filter((p) => !isFreeChatProject(p.id)), list.projectOrder, recent),
    [projects, list.projectOrder, recent],
  );
  const ids = ordered.map((p) => p.id);
  const move = (id: string, offset: -1 | 1) => {
    // Keep projects of other spaces where they were; only this space's order changes.
    const others = list.projectOrder.filter((other) => !ids.includes(other));
    setProjectOrder([...moveInOrder(ids, id, offset), ...others]);
  };
  const activeSpace = spaces.spaces.find((s) => s.id === currentSpaceId(spaces));
  const manySpaces = spaces.supported === true && spaces.spaces.length > 1;

  return (
    <PageChrome title="Projects" variant="large">
        <ChromePage contentStyle={ordered.length ? undefined : { flexGrow: 1 }}>
          {manySpaces ? (
            <View style={{ alignSelf: "flex-start", marginBottom: 12 }}>
              <SpaceSwitcher />
            </View>
          ) : null}
          <ErrorBanner error={error} />
          {ordered.length ? (
            <T tone="secondary" style={{ marginBottom: 24 }}>
              {manySpaces
                ? `${activeSpace ? `Projects in ${activeSpace.name}` : "Projects in every space"}. Touch and hold one to reorder it or move it to another space.`
                : "Projects on your computer. Touch and hold one to reorder, rename or remove it."}
            </T>
          ) : null}
          {ordered.map((project, index) => (
            <ProjectRow
              key={project.id}
              project={project}
              detail={shortPath(project.path, home)}
              menu={projectMenuItems(project, {
                spaces,
                order: {
                  up: index > 0 ? () => move(project.id, -1) : undefined,
                  down: index < ordered.length - 1 ? () => move(project.id, 1) : undefined,
                },
                onError: setError,
              })}
            />
          ))}
          {ordered.length ? (
            <View style={{ marginTop: 24 }}>
              <Button icon="plus" disabled={app.status !== "open"} onPress={() => router.push("/add-project")}>
                Add project
              </Button>
            </View>
          ) : (
            <Empty
              icon="folder"
              title={manySpaces && activeSpace ? `No projects in ${activeSpace.name}` : SPACE_COPY.emptyTitle}
              detail="Add a folder on your computer to start a thread in it."
              action={{ title: "Add project", icon: "plus", disabled: app.status !== "open", onPress: () => router.push("/add-project") }}
            />
          )}
        </ChromePage>
    </PageChrome>
  );
}
