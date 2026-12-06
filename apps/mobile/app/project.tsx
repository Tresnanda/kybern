import { router, useLocalSearchParams } from "expo-router";
import { randomUUID } from "expo-crypto";
import { useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { createCoordinatorStarter } from "../../../packages/kybern-client/src/coordinator";
import { isGroupProject } from "../../../packages/kybern-client/src/groups";
import { GroupRepositories } from "../src/features/GroupRepositories";
import { projectMenuItems } from "../src/features/projectActions";
import { setDraft, useDraft } from "../src/state/draft";
import { homeOf, REMOVE_PROJECT_BODY, removeProjectTitle, shortPath } from "../src/state/projectList";
import type { PullRequest, Thread } from "../src/state/protocol";
import {
  activeConnectionEpoch,
  activeEnvironment,
  currentClient,
  ensureThread,
  errorText,
  refresh,
  rpc,
  useApp,
} from "../src/state/runtime";
import { moveProjectToSpace, SPACE_COPY, useSpaces } from "../src/state/spaces";
import { useLists } from "../src/state/useLists";
import { MenuButton } from "../src/ui/ActionMenu";
import { ChromePage, PageChrome } from "../src/features/PageChrome";
import { confirm } from "../src/ui/Alert";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner, Group, Icon, Row, T } from "../src/ui/primitives";
import { SpaceTile } from "../src/ui/SpaceTile";
import { useTheme } from "../src/ui/theme";
import { showToast } from "../src/ui/Toast";

// One project: start work in it, open its Coordinator, tasks, notes and files,
// its repositories (groups), open pull requests, and where it lives.
export default function ProjectPage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const draft = useDraft();
  const spaces = useSpaces();
  const project = lists.projects.find((p) => p.id === id);
  const [error, setError] = useState("");
  const [coordinator, setCoordinator] = useState<Thread | null>();
  const [opening, setOpening] = useState(false);
  const starter = useRef<ReturnType<typeof createCoordinatorStarter> | null>(null);
  const [prs, setPrs] = useState<PullRequest[] | null>(null);
  const [loadingPrs, setLoadingPrs] = useState(false);
  const home = homeOf(currentClient()?.info?.data_dir);

  useEffect(() => {
    let alive = true;
    if (!id) return;
    setCoordinator(undefined);
    void rpc("coordinator.get", { project_id: id })
      .then((result) => alive && setCoordinator(result ?? null))
      .catch((cause) => alive && setError(errorText(cause, "load the coordinator")));
    return () => {
      alive = false;
    };
  }, [id, app.activeId]);

  if (!project)
    return (
      <PageChrome title="Project">
        <ChromePage>
          <Empty icon="folder" title="Project not found" detail="It may have been removed on your computer." />
        </ChromePage>
      </PageChrome>
    );

  /** Open the project's Coordinator, creating it with the draft's agent when the project has none. */
  async function openCoordinator() {
    if (opening || !project) return;
    if (coordinator) {
      router.push({ pathname: "/thread/[id]", params: { id: coordinator.id } });
      return;
    }
    const provider =
      app.providers.find((item) => item.kind === draft.provider && item.available) ?? app.providers.find((item) => item.available);
    if (!provider) {
      setError("Install a coding agent on your computer, then try again.");
      return;
    }
    const environmentId = activeEnvironment()?.id;
    const epoch = activeConnectionEpoch();
    const changed = () => activeEnvironment()?.id !== environmentId || activeConnectionEpoch() !== epoch;
    setOpening(true);
    setError("");
    try {
      starter.current ??= createCoordinatorStarter((method, params) => rpc(method, params), randomUUID);
      const same = provider.kind === draft.provider;
      const result = await starter.current.start({
        projectId: project.id,
        provider,
        instance: same ? draft.instance : undefined,
        model: same ? draft.model || undefined : undefined,
        effort: same ? draft.effort || undefined : undefined,
        permissionMode: same ? draft.permission : undefined,
      });
      if (changed()) throw new Error("The connected computer changed. Open the Coordinator from that project again.");
      setCoordinator(result.thread);
      void refresh();
      await ensureThread(result.thread.id).catch(() => {});
      router.push({ pathname: "/thread/[id]", params: { id: result.thread.id } });
    } catch (cause) {
      setError(errorText(cause, "set up the coordinator"));
    } finally {
      setOpening(false);
    }
  }

  async function loadPullRequests() {
    if (!project) return;
    setLoadingPrs(true);
    setError("");
    try {
      const result = await rpc("github.pr.list", { project_id: project.id, state: "open", limit: 30 });
      setPrs(result.pull_requests);
    } catch (e) {
      setError(errorText(e, "load pull requests"));
    } finally {
      setLoadingPrs(false);
    }
  }

  const projectSpace = spaces.spaces.find((s) => s.id === project.space_id);
  const spaceMenu: MenuItem[] = spaces.spaces.map((target) => ({
    title: target.name,
    checked: target.id === project.space_id,
    onPress: () => {
      if (target.id === project.space_id) return;
      void moveProjectToSpace(project.id, target.id)
        .then(() => showToast(SPACE_COPY.movedToast(project.name, target.name)))
        .catch(() => setError(SPACE_COPY.moveFailure(project.name)));
    },
  }));
  const remove = () =>
    confirm({
      title: removeProjectTitle(project.name),
      message: REMOVE_PROJECT_BODY,
      confirm: "Remove project",
      onConfirm: () => {
        void rpc("projects.remove", { project_id: project.id })
          .then(async () => {
            await refresh();
            router.back();
          })
          .catch((e) => setError(errorText(e, "remove the project")));
      },
    });
  // Rename and Move to space; Remove is its own row at the bottom.
  const options = projectMenuItems(project, { spaces, onError: setError, onRemoved: () => router.back() }).filter((item) => !item.destructive);

  return (
    <PageChrome
      title={project.name}
      titleAfter={40}
      actions={[{ menu: options, title: project.name, label: "Project options" }]}
    >
      <ChromePage>
        <ErrorBanner error={error} />
        <T variant="title">{project.name}</T>
        <T variant="caption" tone="secondary" selectable numberOfLines={2} ellipsizeMode="middle" style={{ marginVertical: 10 }}>
          {shortPath(project.path, home)}
        </T>
        <Group>
          <Row
            title="Start a thread"
            icon="square.and.pencil"
            onPress={() => {
              setDraft({ projectId: project.id });
              router.dismissTo("/");
            }}
          />
          <Row
            title={coordinator ? "Open Coordinator" : coordinator === null ? "Create Coordinator" : "Coordinator"}
            detail={
              coordinator === undefined
                ? "Checking this project…"
                : opening
                  ? "Setting up the Coordinator…"
                  : coordinator
                    ? coordinator.title
                    : "A persistent chat that plans the work and delegates it to other agents."
            }
            icon="person.2"
            onPress={coordinator === undefined || opening ? undefined : () => void openCoordinator()}
          />
          <Row title="Tasks" icon="checklist" onPress={() => router.push({ pathname: "/todo", params: { projectId: project.id } })} />
          <Row title="Notes" icon="doc.text" onPress={() => router.push({ pathname: "/notes", params: { projectId: project.id } })} />
          <Row
            title="Pull requests"
            icon="arrow.triangle.pull"
            onPress={() => router.push({ pathname: "/pulls", params: { projectId: project.id } })}
          />
          <Row
            title="Browse files"
            icon="folder"
            onPress={() => router.push({ pathname: "/workspace", params: { projectId: project.id, tab: "Files" } })}
          />
        </Group>

        {spaces.supported && spaces.spaces.length ? (
          <Group title="Space">
            {spaces.spaces.length > 1 ? (
              <MenuButton items={spaceMenu} title="Move to space" label={`${projectSpace?.name ?? "No space"}. Move ${project.name} to another space`} radius={0}>
                <SpaceLine name={projectSpace?.name ?? "No space"} tile={projectSpace ? <SpaceTile space={projectSpace} size={21} /> : undefined} movable />
              </MenuButton>
            ) : (
              <SpaceLine name={projectSpace?.name ?? "No space"} tile={projectSpace ? <SpaceTile space={projectSpace} size={21} /> : undefined} />
            )}
            <T variant="caption" tone="muted">
              Its threads, notes and tasks show in this space.
            </T>
          </Group>
        ) : null}

        {isGroupProject(project) ? <GroupRepositories project={project} onChanged={() => void refresh()} /> : null}

        <Group title="Open pull requests">
          {prs === null ? (
            <Button busy={loadingPrs} onPress={() => void loadPullRequests()}>
              Load pull requests
            </Button>
          ) : prs.length ? (
            prs.map((pr) => (
              <Row
                key={`${pr.repo ?? ""}:${pr.number}`}
                title={pr.title}
                detail={`${pr.repo ? `${project.members?.find((m) => m.path === pr.repo)?.name ?? pr.repo} · ` : ""}#${pr.number} · ${pr.head} → ${pr.base}${pr.is_draft ? " · Draft" : ""}`}
                detailLines={1}
                icon="arrow.triangle.pull"
                onPress={() => void Linking.openURL(pr.url)}
              />
            ))
          ) : (
            <T tone="secondary">No open pull requests.</T>
          )}
        </Group>

        <Row title="Remove project" icon="minus.circle" danger onPress={remove} trailing={<View />} />
        <T variant="caption" tone="muted" style={{ marginTop: -6 }}>
          {REMOVE_PROJECT_BODY}
        </T>
      </ChromePage>
    </PageChrome>
  );
}

/** The space row: its tile, name and, with another space to go to, "Move". */
function SpaceLine({ name, tile, movable }: { name: string; tile?: React.ReactNode; movable?: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 15 }}>
      {tile ?? <Icon name="square.stack.3d.up" color={colors.secondary} />}
      <T variant="label" style={{ flex: 1 }}>
        {name}
      </T>
      {movable ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <T variant="caption" tone="secondary">Move</T>
          <Icon name="chevron.up.chevron.down" size={11} color={colors.muted} />
        </View>
      ) : null}
    </View>
  );
}
