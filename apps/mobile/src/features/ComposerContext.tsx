// Where a new thread runs, as one quiet line inside Home's composer card, above
// the input:
//
//   📁 demo · 💻 SatyaMas · ⑂ feature  ⌄                3 working
//
// Only what isn't the default shows (composerContextModel.ts): the project always,
// the machine when there are several, the workspace when it's a worktree, a base
// branch that isn't the current one. Each part opens its own picker; the trailing
// ⌄ opens Thread setup, where the worktree and base branch are chosen. Footnote
// text: the project in ink at 500, the rest secondary, icons at 12 pt, middle
// dots between. One line: parts give way from the end, the project truncates in
// its middle. Targets reach 44 pt by overhanging the 24 pt line.
import { Fragment, type ReactNode } from "react";
import { View } from "react-native";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import type { ContextPart } from "./composerContextModel";

const LINE = 24;
const SLOP = { top: 10, bottom: 10 };
const ICONS: Record<ContextPart["kind"], IconName> = {
  project: "folder",
  machine: "laptopcomputer",
  workspace: "doc.on.doc",
  branch: "arrow.triangle.branch",
};
const SPOKEN: Record<ContextPart["kind"], string> = {
  project: "Project",
  machine: "Machine",
  workspace: "Workspace",
  branch: "Base branch",
};

export function ComposerContextLine({
  parts,
  onPart,
  machine,
  onMore,
  trailing,
}: {
  parts: readonly ContextPart[];
  onPart: (part: ContextPart) => void;
  /** The machine part draws its own menu (`MachineChip layout="inline"`). */
  machine?: ReactNode;
  /** The trailing ⌄: Thread setup. Absent without a project. */
  onMore?: () => void;
  /** Right-aligned, outside the line's parts (agent activity). */
  trailing?: ReactNode;
}) {
  const { colors } = useTheme();
  const dot = (
    <T variant="footnote" tone="muted" accessible={false}>
      {" · "}
    </T>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", height: LINE, paddingHorizontal: 10, marginTop: 2, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0 }}>
        {parts.map((part, i) => {
          const project = part.kind === "project";
          return (
            <Fragment key={part.kind}>
              {i > 0 && dot}
              {part.kind === "machine" && machine ? (
                machine
              ) : (
                <Tap
                  label={
                    project && !part.set
                      ? part.text
                      : `${SPOKEN[part.kind]} ${part.text}, double-tap to change`
                  }
                  feedback="highlight"
                  hitSlop={SLOP}
                  onPress={() => onPart(part)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    minHeight: LINE,
                    minWidth: 0,
                    // The project holds its place longest; later parts give way first.
                    flexShrink: project ? 1 : 2,
                  }}
                >
                  <Icon name={ICONS[part.kind]} size={12} color={project ? colors.ink : colors.secondary} />
                  <T
                    variant="footnote"
                    tone={project ? "ink" : "secondary"}
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    style={{ flexShrink: 1, fontWeight: project ? "500" : "400" }}
                  >
                    {part.text}
                  </T>
                </Tap>
              )}
            </Fragment>
          );
        })}
        {onMore && (
          <Tap
            label="Thread setup, double-tap to choose a worktree or base branch"
            feedback="highlight"
            hitSlop={SLOP}
            onPress={onMore}
            style={{ minHeight: LINE, minWidth: 28, alignItems: "center" }}
          >
            <Icon name="chevron.down" size={10} color={colors.muted} />
          </Tap>
        )}
      </View>
      {trailing ? <View style={{ marginStart: "auto", paddingStart: 8 }}>{trailing}</View> : null}
    </View>
  );
}
