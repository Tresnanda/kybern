// Where a new thread runs, as a row of small capsules at the top of Home's
// composer card, above the input. Each capsule is its own picker:
//
//   (📁 demo ⌄) (💻 SatyaMas ⌄) (⑂ New worktree · feature ⌄)        3 working
//
//   project    the project picker sheet (or Connect)
//   machine    the machine menu (MachineChip), only with two or more machines
//   workspace  a menu: This checkout / New worktree, and a worktree's base branch
//
// Capsules match the model pill below: 28 pt, the `well` fill, a 14 pt icon, a
// caption label and a small chevron; 6 pt apart. One row that never wraps: when
// the capsules overflow it scrolls sideways and its ends dissolve (a mask, so it
// works on glass too). Long names truncate in the middle. Each target reaches
// 44 pt through hitSlop.
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { I18nManager, ScrollView, StyleSheet, View } from "react-native";
import type { BranchInfo } from "../state/protocol";
import { rpc } from "../state/runtime";
import { MenuButton } from "../ui/ActionMenu";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { radius, useTheme } from "../ui/theme";
import { useGlass } from "../ui/glass/useGlass";
import { NEW_WORKTREE, THIS_CHECKOUT, type ContextPart } from "./composerContextModel";

/** A capsule's height; its target grows to 44 pt through `CAPSULE_SLOP`. */
export const CAPSULE = 28;
export const CAPSULE_SLOP = { top: 8, bottom: 8 };
const TARGET = 44;
/** How far each end dissolves when the line scrolls. */
const FADE = 20;
/** Long names stop here and truncate in their middle. */
export const NAME_MAX = 168;

export type WorkspaceChoice = {
  projectId: string;
  worktree: boolean;
  /** "" is the current branch. */
  baseBranch: string;
  onChange: (patch: { worktree?: boolean; baseBranch?: string }) => void;
};

/**
 * One context capsule's face: icon, label (middle-truncated), chevron, on the
 * `well` fill the model pill uses. The pressable around it (a Tap or a
 * MenuButton) owns the target; `MachineChip layout="inline"` draws one too.
 */
export function ContextCapsule({ icon, text, detail, strong = false }: { icon: IconName; text: string; detail?: string | null; strong?: boolean }) {
  const { colors } = useTheme();
  const glass = useGlass();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: CAPSULE,
        paddingHorizontal: 10,
        borderRadius: radius.full,
        backgroundColor: glass.tokens.well,
        minWidth: 0,
      }}
    >
      <Icon name={icon} size={14} color={strong ? colors.ink : colors.secondary} />
      <T
        variant="caption"
        tone={strong ? "ink" : "secondary"}
        numberOfLines={1}
        ellipsizeMode="middle"
        style={{ flexShrink: 1, maxWidth: NAME_MAX, fontWeight: strong ? "600" : "500" }}
      >
        {text}
      </T>
      {detail ? (
        <T variant="caption" tone="muted" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, maxWidth: NAME_MAX }}>
          {`· ${detail}`}
        </T>
      ) : null}
      <Icon name="chevron.down" size={9} color={colors.muted} />
    </View>
  );
}

/** The workspace part: This checkout or a new worktree, and the worktree's base branch. */
function WorkspacePart({ part, choice }: { part: Extract<ContextPart, { kind: "workspace" }>; choice: WorkspaceChoice }) {
  const { colors } = useTheme();
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  useEffect(() => {
    let alive = true;
    void rpc("git.branches", { project_id: choice.projectId })
      .then((r) => {
        if (alive) setBranches(r.branches);
      })
      .catch(() => {
        if (alive) setBranches([]);
      });
    return () => {
      alive = false;
    };
  }, [choice.projectId]);
  const current = branches.find((b) => b.is_current)?.name;
  return (
    <MenuButton
      label={`Workspace: ${part.text}${part.branch ? ` from ${part.branch}` : ""}. Change`}
      title="Workspace"
      radius={radius.full}
      hitSlop={CAPSULE_SLOP}
      items={[
        {
          title: THIS_CHECKOUT,
          icon: "folder",
          checked: !choice.worktree,
          onPress: () => choice.onChange({ worktree: false }),
        },
        {
          title: NEW_WORKTREE,
          icon: "arrow.triangle.branch",
          checked: choice.worktree,
          onPress: () => choice.onChange({ worktree: true }),
        },
        ...(choice.worktree
          ? [
              {
                title: "Base branch",
                subtitle: choice.baseBranch || (current ? `Current (${current})` : "Current branch"),
                children: [
                  { title: current ? `Current (${current})` : "Current branch", checked: !choice.baseBranch, onPress: () => choice.onChange({ baseBranch: "" }) },
                  ...branches
                    .filter((b) => !b.is_current)
                    .map((b) => ({ title: b.name, checked: b.name === choice.baseBranch, onPress: () => choice.onChange({ baseBranch: b.name }) })),
                ],
              },
            ]
          : []),
      ]}
    >
      <ContextCapsule icon="arrow.triangle.branch" text={part.text} detail={part.branch} />
    </MenuButton>
  );
}

export function ComposerContextLine({
  parts,
  onProject,
  machine,
  workspace,
  trailing,
}: {
  parts: readonly ContextPart[];
  /** The project part: the project picker, or Connect. */
  onProject: () => void;
  /** The machine capsule's menu (`MachineChip layout="inline"`); without it the machine is named. */
  machine?: ReactNode;
  /** The workspace part's choice; without it the part isn't drawn. */
  workspace?: WorkspaceChoice;
  /** Right-aligned, outside the line's parts (agent activity). */
  trailing?: ReactNode;
}) {
  const [width, setWidth] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(true);
  const overflows = contentWidth > width + 1;
  const row = (
    <ScrollView
      horizontal
      style={{ flex: 1 }}
      showsHorizontalScrollIndicator={false}
      scrollEnabled={overflows}
      scrollEventThrottle={32}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      onContentSizeChange={(w) => {
        setContentWidth(w);
        setAtEnd(w <= width + 1);
      }}
      onScroll={(e) => {
        const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
        const start = contentOffset.x <= 1;
        const end = contentOffset.x + layoutMeasurement.width >= contentSize.width - 1;
        if (start !== atStart) setAtStart(start);
        if (end !== atEnd) setAtEnd(end);
      }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10 }}
    >
      {parts.map((part) => (
        <Fragment key={part.kind}>
          {part.kind === "project" ? (
            <Tap
              label={part.set ? `Project ${part.text}. Change` : part.text}
              hitSlop={CAPSULE_SLOP}
              onPress={onProject}
              style={{ minHeight: CAPSULE, borderRadius: radius.full }}
            >
              <ContextCapsule icon="folder" text={part.text} strong />
            </Tap>
          ) : part.kind === "machine" ? (
            (machine ?? (
              <View accessible accessibilityLabel={`Runs on ${part.text}`}>
                <ContextCapsule icon="laptopcomputer" text={part.text} />
              </View>
            ))
          ) : workspace ? (
            <WorkspacePart part={part} choice={workspace} />
          ) : null}
        </Fragment>
      ))}
    </ScrollView>
  );
  const start = width ? FADE / width : 0;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", height: CAPSULE, marginTop: 2, gap: 4 }}>
      {/* The 44 pt row overhangs the capsules so the scroller never clips their targets. */}
      <View style={{ flex: 1, minWidth: 0, height: TARGET, marginVertical: -(TARGET - CAPSULE) / 2 }}>
        {overflows ? (
          <MaskedView
            style={{ flex: 1 }}
            maskElement={
              <LinearGradient
                colors={[atStart ? "#000" : "#0000", "#000", "#000", atEnd ? "#000" : "#0000"]}
                locations={[0, start, 1 - start, 1]}
                start={{ x: I18nManager.isRTL ? 1 : 0, y: 0 }}
                end={{ x: I18nManager.isRTL ? 0 : 1, y: 0 }}
                style={StyleSheet.absoluteFill}
              />
            }
          >
            {row}
          </MaskedView>
        ) : (
          row
        )}
      </View>
      {trailing ? <View style={{ paddingStart: 4, paddingEnd: 10 }}>{trailing}</View> : null}
    </View>
  );
}
