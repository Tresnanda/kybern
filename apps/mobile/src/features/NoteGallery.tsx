// The Notes page's gallery pieces: the project chips under the search field,
// the pinned notes' tinted cards and the per-project section header. The cards
// match Home's bento (radius.lg, 16 pt padding, the same surface and a 0.97
// press); nothing animates in, since Notes opens many times a day.
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { ScrollView, View } from "react-native";
import type { NoteChip } from "../state/notesModel";
import { checklistBadge, noteTitle } from "../state/notesModel";
import type { NoteSummary } from "../state/protocol";
import { useProjects } from "../state/runtime";
import { projectColor } from "../state/tasksModel";
import { relativeTime } from "../state/threadList";
import { ContextMenu } from "../ui/ActionMenu";
import { GlassSurface } from "../ui/glass";
import { Icon, IconButton, styles, T, Tap } from "../ui/primitives";
import { ProjectDot } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { noteMenuItems } from "./noteActions";
import { previewWithoutTitle } from "./noteText";
import { SpaceSwitcher } from "./Spaces";

/** A card's inner padding, as Home's tiles. */
const PAD = 16;
/** The gap between cards, in both directions, as Home's bento. */
export const CARD_GAP = space.md;

/**
 * The space chip (when there are spaces to switch between), then All, Global
 * and one chip per project with notes. The active chip is ink-filled; the rest
 * sit on the raised fill. The row scrolls sideways past the page's margins.
 */
export function NoteChips({
  chips,
  scope,
  onChange,
}: {
  chips: readonly NoteChip[];
  scope: string;
  onChange: (scope: string) => void;
}) {
  const { colors } = useTheme();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      accessibilityLabel="Show notes from"
      keyboardShouldPersistTaps="handled"
      style={{ marginHorizontal: -24 }}
      contentContainerStyle={{ paddingHorizontal: 24, gap: space.sm, alignItems: "center" }}
    >
      <SpaceSwitcher compact />
      {/* A lone "All" filters nothing, so it is left out. */}
      {(chips.length > 1 ? chips : []).map((chip) => {
        const selected = chip.scope === scope;
        return (
          <Tap
            key={chip.scope}
            label={chip.scope === "all" ? "All projects" : chip.label}
            selected={selected}
            hitSlop={{ top: 4, bottom: 4 }}
            onPress={() => {
              if (selected) return;
              void Haptics.selectionAsync();
              onChange(chip.scope);
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
              minHeight: 36,
              paddingHorizontal: 14,
              borderRadius: radius.full,
              backgroundColor: selected ? colors.prominent : colors.raised,
            }}
          >
            {chip.scope === "all" ? null : (
              <ProjectDot projectId={chip.scope === "global" ? null : chip.scope} />
            )}
            <T
              variant="label"
              numberOfLines={1}
              style={{ color: selected ? colors.onProminent : colors.ink, maxWidth: 180 }}
            >
              {chip.label}
            </T>
          </Tap>
        );
      })}
    </ScrollView>
  );
}

/** A note's project colour at about 14 % over the card; Global (no project) takes the ring's neutral grey. */
function useTint(projectId: string | null | undefined) {
  const { dark } = useTheme();
  const projects = useProjects();
  if (!projectId) return dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.04)";
  return `${projectColor(projectId, dark, projects)}24`;
}

/**
 * A pinned note as a card: the title (up to three lines), its preview (up to
 * four), a checklist count when it has one, then the project's dot, name and
 * age on the bottom line. Cards in a row share the taller one's height, so the
 * footers line up. Tap opens the note; long-press opens its menu.
 */
export function NoteCard({
  note,
  place,
  snippet,
}: {
  note: NoteSummary;
  /** The project's name, "Global" or "Chats". */
  place: string;
  snippet?: string;
}) {
  const { colors } = useTheme();
  const tint = useTint(note.scope === "global" ? null : note.project_id);
  const preview = snippet ?? previewWithoutTitle(note.preview ?? "", note.title);
  const badge = checklistBadge(note);
  const title = noteTitle(note);
  const when = relativeTime(note.updated_at);
  return (
    <ContextMenu items={noteMenuItems(note)} title={title} radius={radius.lg} style={{ flex: 1 }}>
      {({ onLongPress }) => (
        <Tap
          label={`${title}, pinned, ${place}, ${when}${badge ? `, ${badge} done` : ""}`}
          pressScale={0.97}
          onPress={() => router.push({ pathname: "/note", params: { id: note.id } })}
          onLongPress={onLongPress}
          style={{ flex: 1, alignSelf: "stretch" }}
        >
          <GlassSurface radius={radius.lg} lift="small" style={{ flex: 1, padding: PAD, gap: space.sm }}>
            <View
              pointerEvents="none"
              style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, borderRadius: radius.lg, backgroundColor: tint }}
            />
            <T variant="label" numberOfLines={3} tone={note.title.trim() ? "ink" : "muted"} style={{ fontWeight: "600" }}>
              {title}
            </T>
            {preview ? (
              <T variant="footnote" tone="secondary" numberOfLines={4}>
                {preview}
              </T>
            ) : null}
            {badge ? (
              <View style={[styles.line, { gap: 4 }]}>
                <Icon name="checkmark.square.fill" size={11} color={colors.secondary} />
                <T variant="caption" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
                  {badge}
                </T>
              </View>
            ) : null}
            <View style={[styles.line, { gap: 6, marginTop: "auto", paddingTop: space.xs }]}>
              <ProjectDot projectId={note.scope === "global" ? null : note.project_id} />
              <T variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                {place}
              </T>
              <T variant="caption" tone="muted" numberOfLines={1} style={{ marginStart: "auto", fontVariant: ["tabular-nums"] }}>
                {when}
              </T>
            </View>
          </GlassSurface>
        </Tap>
      )}
    </ContextMenu>
  );
}

/**
 * A section's heading: the project's dot (Global's ring), its name and a muted
 * count, a subtitle where the place needs one ("On Mac mini"), and "+" for a
 * new note there. Collapsible sections (Chats, Recently deleted) show a
 * chevron and toggle on tap.
 */
export function SectionHeader({
  title,
  count,
  dot,
  subtitle,
  onAdd,
  addLabel,
  open,
  onToggle,
}: {
  title: string;
  count?: number;
  /** A project id, `null` for Global's ring, or undefined for no dot. */
  dot?: string | null;
  subtitle?: string;
  onAdd?: () => void;
  addLabel?: string;
  open?: boolean;
  onToggle?: () => void;
}) {
  const { colors } = useTheme();
  const body = (
    <View style={{ flex: 1, gap: 2 }}>
      <View style={[styles.line, { gap: 8 }]}>
        {dot !== undefined ? <ProjectDot projectId={dot} size={8} /> : null}
        <T variant="sectionHeader" accessibilityRole="header" numberOfLines={1} style={{ flexShrink: 1 }}>
          {title}
        </T>
        {count ? (
          <T variant="count" tone="muted">
            {count}
          </T>
        ) : null}
        {onToggle ? (
          <Icon name={open ? "chevron.down" : "chevron.right"} size={11} color={colors.muted} />
        ) : null}
      </View>
      {subtitle ? (
        <T variant="caption" tone="muted" numberOfLines={1}>
          {subtitle}
        </T>
      ) : null}
    </View>
  );
  return (
    // Top-aligned with 12 pt above the heading, so the 44 pt "+" centres on the
    // heading's line, not on the heading and its subtitle together.
    <View style={[styles.spread, { alignItems: "flex-start", marginTop: 20, gap: 4 }]}>
      {onToggle ? (
        <Tap
          label={`${title}, ${open ? "expanded" : "collapsed"}`}
          expanded={open}
          static
          onPress={onToggle}
          style={{ flex: 1, paddingVertical: 12 }}
        >
          {body}
        </Tap>
      ) : (
        <View style={{ flex: 1, paddingVertical: 12 }}>{body}</View>
      )}
      {onAdd ? <IconButton name="plus" label={addLabel ?? "New note"} onPress={onAdd} /> : null}
    </View>
  );
}
