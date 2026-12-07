import { router, useLocalSearchParams } from "expo-router";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  GROUP_COPY,
  memberSelectionError,
  memberSelectionHelper,
  orderMemberPaths,
  selectedCountLabel,
} from "../../../packages/kybern-client/src/groups";
import { setDraft } from "../src/state/draft";
import { candidateDetail, toggleCandidate } from "../src/state/groups";
import type { ProjectsBrowseResult, ProjectsScanReposResult } from "../src/state/protocol";
import { errorText, machineHub, refresh, rpc, supportsGroupProjects } from "../src/state/runtime";
import { choiceMenu, choiceTarget, useMachineChoice } from "../src/state/machineChoice";
import { machineClient } from "../src/state/machineRequests";
import { homeOf, shortPath } from "../src/state/projectList";
import type { MachineId } from "../src/state/protocol";
import { useLists } from "../src/state/useLists";
import { MenuButton } from "../src/ui/ActionMenu";
import { CheckRow } from "../src/ui/CheckRow";
import { Button, ErrorBanner, Field, Icon, Row, T, Tap, styles } from "../src/ui/primitives";
import { Segmented } from "../src/ui/Segmented";
import { MONO, useTheme } from "../src/ui/theme";
import { TextInput } from "../src/ui/Text";

type Kind = "single" | "group";

// The form below the Segmented changes height, so it cross-fades in place rather than sliding.
const swap = FadeIn.duration(150).reduceMotion(ReduceMotion.Never);

/** One `projects.browse` listing at a time; a newer request wins over a slower one. */
function useBrowse(target: MachineId | undefined) {
  const [browse, setBrowse] = useState<ProjectsBrowseResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  async function open(path?: string) {
    const id = ++request.current;
    setBusy(true);
    setError("");
    try {
      const result = await rpc("projects.browse", path ? { path } : {}, target);
      if (id === request.current) setBrowse(result);
      return result;
    } catch (e) {
      if (id === request.current) setError(errorText(e, "open that folder"));
    } finally {
      if (id === request.current) setBusy(false);
    }
  }
  return { browse, busy, error, open, close: () => setBrowse(undefined) };
}

function FolderList({
  browse,
  root,
  onOpen,
  choose,
  target,
}: {
  browse: ProjectsBrowseResult;
  /** Browsing stays inside this folder ("Add folder…"). */
  root?: string;
  onOpen: (path: string) => void;
  choose?: { title: string; disabled?: boolean; onPress: () => void };
  /** The machine the folders are on; undefined is the computer the phone is at. */
  target?: MachineId;
}) {
  const home = homeOf(machineClient(target)?.info?.data_dir);
  const atRoot = !!root && browse.path === root;
  return (
    <View style={{ marginTop: 8 }}>
      <T variant="caption" tone="secondary" selectable>
        Folders in {shortPath(browse.path, home)}
      </T>
      {choose && !choose.disabled && <Row title={choose.title} icon="checkmark" onPress={choose.onPress} />}
      {browse.parent && !atRoot && <Row title="Parent folder" icon="arrow.up" onPress={() => onOpen(browse.parent!)} />}
      {browse.directories.map((d) => (
        <Row key={d.path} title={d.name} icon="folder" onPress={() => onOpen(d.path)} />
      ))}
      {!browse.directories.length && (
        <T tone="secondary" style={{ marginTop: 12 }}>
          No subfolders here.
        </T>
      )}
      {browse.has_more && (
        <T variant="caption" tone="secondary">
          Enter a folder path above to find more folders.
        </T>
      )}
    </View>
  );
}

export default function AddProject() {
  const { projectId } = useLocalSearchParams<{ projectId?: string }>();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const group = projectId ? lists.projects.find((p) => p.id === projectId) : undefined;
  const [kind, setKind] = useState<Kind>(projectId ? "group" : "single");
  const groups = supportsGroupProjects();
  if (projectId)
    return (
      <PageChrome title={GROUP_COPY.addRepositories.replace("…", "")}>
        {group ? (
          <GroupForm existing={group} target={machineHub().routeFor({ project_id: group.id })} />
        ) : (
          <ChromePage>
            <T tone="secondary">This project is no longer on your computer.</T>
          </ChromePage>
        )}
      </PageChrome>
    );
  const picker = groups ? (
    <Segmented
      label="Project type"
      value={kind}
      onChange={setKind}
      options={[
        { value: "single", label: "One repository" },
        { value: "group", label: "Group of repositories" },
      ]}
    />
  ) : null;
  return (
    <PageChrome title="Add project">
      <NewProject kind={kind} picker={picker} />
    </PageChrome>
  );
}

/** A new project goes on the machine picked here: the computer the phone is at, or another live one while it is away. */
function NewProject({ kind, picker }: { kind: Kind; picker: React.ReactNode }) {
  const { colors } = useTheme();
  const { choice, pick } = useMachineChoice();
  const target = choiceTarget(choice);
  const where = choice?.name ?? "your computer";
  const header = choice ? (
    <>
      <MenuButton items={choiceMenu(choice, pick)} title="Add the project on" label={`Machine: ${choice.name}. Choose another machine`} radius={0}>
        <View style={[styles.line, { gap: 14, paddingVertical: 15 }]}>
          <Icon name="laptopcomputer" color={colors.secondary} />
          <T variant="label" style={{ flex: 1 }}>
            Machine
          </T>
          <T variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
            {choice.name}
          </T>
          <Icon name="chevron.up.chevron.down" size={11} color={colors.muted} />
        </View>
      </MenuButton>
      {picker ? <View style={{ marginTop: 12 }}>{picker}</View> : null}
    </>
  ) : picker;
  // Another machine starts over: its folders and repositories are its own.
  return kind === "group"
    ? <GroupForm key={target ?? "here"} header={header} target={target} />
    : <SingleForm key={target ?? "here"} header={header} target={target} where={where} />;
}

function SingleForm({ header, target, where }: { header: React.ReactNode; target?: MachineId; where: string }) {
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const folders = useBrowse(target);
  async function directories(next?: string) {
    const result = await folders.open(next);
    if (result) setPath(result.path);
  }
  useEffect(() => {
    void directories();
  }, []);
  async function add() {
    setBusy(true);
    setError("");
    try {
      const project = await rpc("projects.add", {
        path: path.trim(),
        name: name.trim() || undefined,
      }, target);
      await refresh(target);
      setDraft({ projectId: project.id, baseBranch: "" });
      router.dismissTo("/");
    } catch (e) {
      setError(errorText(e, "add the project"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <ChromePage>
      {header}
      <Animated.View entering={header ? swap : undefined}>
        <T tone="secondary" style={{ marginTop: header ? 14 : 0, marginBottom: 24 }}>
          {where === "your computer"
            ? "Choose an existing folder on your computer. It will also appear in the desktop app."
            : `Choose an existing folder on ${where}. It will also appear in Kybern on ${where}.`}
        </T>
        <View style={{ gap: 16 }}>
          <Field
            label={`Folder on ${where}`}
            value={path}
            onChangeText={setPath}
            autoCorrect={false}
            autoCapitalize="none"
            placeholder="/Users/you/projects/my-app"
          />
          <Button busy={busy || folders.busy} onPress={() => void directories(path)}>
            Browse folder
          </Button>
          <Field label="Project name (optional)" value={name} onChangeText={setName} placeholder="Use folder name" />
          <ErrorBanner error={error || folders.error} />
          <Button role="prominent" busy={busy} disabled={!path.trim()} onPress={() => void add()}>
            Add this folder
          </Button>
        </View>
        {folders.browse && (
          <View style={{ marginTop: 16 }}>
            <FolderList browse={folders.browse} target={target} onOpen={(next) => void directories(next)} />
          </View>
        )}
      </Animated.View>
    </ChromePage>
  );
}

/**
 * A group project, or more repositories for an existing one (`existing`). The
 * checklist starts empty: Kybern never picks repositories for the user.
 */
function GroupForm({
  header,
  existing,
  target,
}: {
  header?: React.ReactNode;
  existing?: { id: string; name: string; path: string; members?: { path: string }[] };
  /** The machine the group is on; undefined is the computer the phone is at. */
  target?: MachineId;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [folder, setFolder] = useState(existing?.path ?? "");
  const [scan, setScan] = useState<ProjectsScanReposResult>();
  const [include, setInclude] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [browsing, setBrowsing] = useState<"folder" | "add" | null>(null);
  const [scanning, setScanning] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const folders = useBrowse(target);
  const scanRequest = useRef(0);
  const memberPaths = new Set(existing?.members?.map((member) => member.path) ?? []);

  async function look(path: string, extra: string[] = include) {
    if (!path.trim()) return;
    const id = ++scanRequest.current;
    setScanning(true);
    setError("");
    try {
      const result = await rpc("projects.scan_repos", { path: path.trim(), ...(extra.length ? { include: extra } : {}) }, target);
      if (id !== scanRequest.current) return;
      setScan(result);
      setFolder(result.path);
      const selectable = new Set(result.candidates.filter((c) => !c.submodule_of && !memberPaths.has(c.path)).map((c) => c.path));
      // Folders picked with "Add folder…" are an explicit choice; scanned ones stay unticked.
      const added = result.candidates.filter((c) => c.added && selectable.has(c.path)).map((c) => c.path);
      setSelected((current) => orderMemberPaths([...current.filter((p) => selectable.has(p)), ...added]));
    } catch (e) {
      if (id === scanRequest.current) setError(errorText(e, "scan for repositories"));
    } finally {
      if (id === scanRequest.current) setScanning(false);
    }
  }
  useEffect(() => {
    if (existing) void look(existing.path, []);
  }, [existing?.id]);

  function chooseFolder(path: string) {
    setBrowsing(null);
    folders.close();
    setInclude([]);
    setSelected([]);
    void look(path, []);
  }
  function addFolder(path: string) {
    setBrowsing(null);
    folders.close();
    const next = [...new Set([...include, path])];
    setInclude(next);
    void look(scan?.path ?? folder, next);
  }

  const candidates = (scan?.candidates ?? []).filter((c) => !memberPaths.has(c.path));
  const selectable = candidates.filter((c) => !c.submodule_of);
  const allSelected = existing ? [...memberPaths, ...selected] : selected;
  const blocked = existing ? (selected.length ? null : "Select a repository to add.") : memberSelectionError(selected);
  const helper = existing
    ? selected.length
      ? `New chats get ${selected.length === 1 ? "it" : "them"}; existing chats keep the repositories they started with.`
      : "Select the repositories to add."
    : memberSelectionHelper(selected);
  const duplicate = !existing && scan?.existing_project_id ? scan.existing_project_id : null;

  async function submit() {
    if (!scan || blocked || duplicate) return;
    setAdding(true);
    setError("");
    try {
      if (existing) {
        await rpc("projects.update", { project_id: existing.id, members: orderMemberPaths(allSelected) }, target);
        await refresh(target);
        router.back();
      } else {
        const project = await rpc("projects.add", { path: scan.path, kind: "group", members: orderMemberPaths(selected) }, target);
        await refresh(target);
        setDraft({ projectId: project.id, baseBranch: "" });
        router.dismissTo("/");
      }
    } catch (e) {
      setError(errorText(e, "add the project group"));
    } finally {
      setAdding(false);
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <ChromePage>
        {header}
        <Animated.View entering={header ? swap : undefined}>
          <T variant="caption" tone="secondary" style={{ marginTop: header ? 14 : 0 }}>
            {existing ? GROUP_COPY.addRepositoriesBody(existing.path) : GROUP_COPY.newGroupSubtitleMobile}
          </T>
          {!existing && (
            <>
              <T variant="label" style={{ marginTop: 20, marginBottom: 8 }}>
                {GROUP_COPY.groupFolder}
              </T>
              <View
                style={[
                  styles.line,
                  {
                    minHeight: 52,
                    borderRadius: 16,
                    borderWidth: 1,
                    borderColor: colors.line,
                    backgroundColor: colors.surface,
                    paddingStart: 15,
                    paddingEnd: 4,
                  },
                ]}
              >
                <TextInput
                  underlineColorAndroid="transparent"
                  accessibilityLabel={GROUP_COPY.groupFolder}
                  value={folder}
                  onChangeText={setFolder}
                  onSubmitEditing={() => chooseFolder(folder)}
                  returnKeyType="search"
                  autoCorrect={false}
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="~/work/acme"
                  placeholderTextColor={colors.muted}
                  selectionColor={colors.accent}
                  // No body line height: iOS drops a single-line input's baseline under it and clips descenders.
                  style={{
                    flex: 1,
                    alignSelf: "stretch",
                    color: colors.ink,
                    fontFamily: MONO,
                    fontSize: 15,
                    letterSpacing: 0,
                  }}
                />
                <Tap
                  label="Browse folders"
                  onPress={() => {
                    if (browsing === "folder") {
                      setBrowsing(null);
                      folders.close();
                      return;
                    }
                    setBrowsing("folder");
                    void folders.open(folder.trim() || undefined);
                  }}
                  style={{ paddingHorizontal: 12, alignItems: "center" }}
                >
                  <T variant="label" tone="accent">
                    {GROUP_COPY.browse}
                  </T>
                </Tap>
              </View>
              {browsing === "folder" && folders.browse && (
                <FolderList
                  browse={folders.browse}
                  target={target}
                  onOpen={(path) => void folders.open(path)}
                  choose={{ title: "Use this folder", onPress: () => chooseFolder(folders.browse!.path) }}
                />
              )}
            </>
          )}
          <ErrorBanner error={error || folders.error} onRetry={error && folder ? () => void look(folder) : undefined} />
          {duplicate && (
            <View style={[styles.spread, { marginTop: 16 }]}>
              <T variant="label" tone="warning" style={{ flex: 1 }}>
                {GROUP_COPY.alreadyProject(scan!.name)}
              </T>
              <Tap
                label={GROUP_COPY.openIt}
                onPress={() => {
                  setDraft({ projectId: duplicate, baseBranch: "" });
                  router.dismissTo("/");
                }}
              >
                <T variant="label" tone="accent">
                  {GROUP_COPY.openIt}
                </T>
              </Tap>
            </View>
          )}
          {scanning && !scan && (
            <T variant="caption" tone="secondary" style={{ marginTop: 20 }}>
              {GROUP_COPY.scanning(folder.split("/").filter(Boolean).pop() ?? folder)}
            </T>
          )}
          {scan && (
            <View style={{ marginTop: 20 }}>
              <View style={[styles.spread, { marginBottom: 4 }]}>
                <T variant="caption" tone="secondary">
                  {scanning ? GROUP_COPY.scanning(scan.name) : `Repositories in ${scan.name}`}
                </T>
                {!!selectable.length && (
                  <T variant="caption" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
                    {selectedCountLabel(selected.length, selectable.length)}
                  </T>
                )}
              </View>
              {!candidates.length && (
                <View style={{ gap: 4, paddingVertical: 12 }}>
                  <T variant="label">
                    {existing ? `Every repository in ${scan.name} is already in the group` : GROUP_COPY.nothingFoundTitle(scan.name)}
                  </T>
                  <T variant="caption" tone="secondary">
                    {GROUP_COPY.nothingFoundBody}
                  </T>
                </View>
              )}
              {candidates.map((candidate) => (
                <CheckRow
                  key={candidate.path}
                  title={candidate.path === "." ? `${candidate.name} (${GROUP_COPY.groupFolderItself})` : candidate.name}
                  detail={candidate.submodule_of ? GROUP_COPY.submoduleOf(candidate.submodule_of) : candidateDetail(candidate) || undefined}
                  checked={selected.includes(candidate.path)}
                  disabled={!!candidate.submodule_of}
                  onToggle={() => setSelected((current) => toggleCandidate(current, candidate.path))}
                />
              ))}
              {scan.rejected?.map((item) => (
                <T key={item.path} variant="caption" tone="warning" style={{ marginTop: 6 }}>
                  {item.reason}
                </T>
              ))}
              {scan.truncated && (
                <T variant="caption" tone="secondary" style={{ marginTop: 6 }}>
                  Kybern stopped looking after 200 repositories. Use {GROUP_COPY.addFolder} for one it didn’t reach.
                </T>
              )}
              <Tap
                label={GROUP_COPY.addFolder}
                onPress={() => {
                  if (browsing === "add") {
                    setBrowsing(null);
                    folders.close();
                    return;
                  }
                  setBrowsing("add");
                  void folders.open(scan.path);
                }}
                style={[styles.line, { gap: 14, minHeight: 52, justifyContent: "flex-start" }]}
              >
                <View style={{ width: 24, alignItems: "center" }}>
                  <Icon name="folder.badge.plus" size={20} color={colors.accent} />
                </View>
                <T variant="label" tone="accent">
                  {GROUP_COPY.addFolder}
                </T>
              </Tap>
              {browsing === "add" && folders.browse && (
                <FolderList
                  browse={folders.browse}
                  target={target}
                  root={scan.path}
                  onOpen={(path) => void folders.open(path)}
                  choose={{
                    title: "Add this folder",
                    disabled: folders.browse.path === scan.path,
                    onPress: () => addFolder(folders.browse!.path),
                  }}
                />
              )}
            </View>
          )}
        </Animated.View>
      </ChromePage>
      {scan && (
        <View style={{ paddingHorizontal: 24, paddingTop: 10, paddingBottom: insets.bottom + 12, backgroundColor: colors.background, gap: 10 }}>
          <T variant="caption" tone={blocked && selected.length ? "warning" : "secondary"} style={{ textAlign: "center" }} accessibilityLiveRegion="polite">
            {helper}
          </T>
          <View style={{ width: "100%", maxWidth: 712, alignSelf: "center" }}>
            <Button role="prominent" busy={adding} disabled={!!blocked || !!duplicate || scanning} onPress={() => void submit()}>
              {existing ? (selected.length ? GROUP_COPY.addRepositoriesButton(selected.length) : "Add repositories") : GROUP_COPY.addGroup}
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}
