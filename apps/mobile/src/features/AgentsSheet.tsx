// The Agents sheet: everything a thread started, in one place (ux-thread H2, H6, H9).
//
//   AgentsList          Agents (live open, finished folded) | Processes (running only;
//                       the segment hides when none run), inbox-style rows. Rendered by the `/agents` sheet, the
//                       full-screen `/tasks` route and the iPad inspector. Agents at work in sandboxes stand
//                       under theirs, below the price and "Stop all" (`SandboxAgents.tsx`).
//   RunningProcessesRow a compact transcript row ("3 processes running ›") that opens
//                       the sheet on Processes, so a running thread never lists every
//                       process at once. The transcript lane places it.
//   openAgents          opens the sheet from anywhere.
import { router } from "expo-router";
import { Fragment, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import Animated, { FadeOut, LinearTransition, useReducedMotion, withTiming } from "react-native-reanimated";
import { DURATION, EASE_OUT } from "../components/liquid/motion";
import { agentsModel, type AgentRow, type AgentsModel } from "../state/agents";
import type { RuntimeTask, Thread } from "../state/protocol";
import { summonAgentRequest, useThreadWaits } from "../state/surfaced";
import { count } from "../state/format";
import { useChildThreads } from "./ChildThreads";
import { HeldSection, useThreadHeld } from "./HeldMessages";
import { SectionHeader } from "../ui/List";
import { Segmented } from "../ui/Segmented";
import { agentGroups, agentsSegments, answersHere, liveProcessesOnly, rowParts, shownSegment, type AgentsSegment } from "./agentsListModel";
import { SandboxAgentsHead, sandboxRows, useSandboxAgents } from "./SandboxAgents";
import { Empty, Icon, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { ServiceTile } from "../ui/ServiceTile";
import { AttentionDot, StatusGlyph } from "../ui/TaskGlyphs";
import { MONO, radius, space, useTheme } from "../ui/theme";

export type { AgentsSegment };

/** Opens the Agents sheet for a thread, optionally on one segment. */
export function openAgents(threadId: string, segment?: AgentsSegment) {
  router.push({ pathname: "/agents", params: { threadId, ...(segment ? { segment } : null) } });
}

/** A clock for live elapsed text: ticks once a second only while something runs. */
function useNow(live: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

/**
 * The model for a thread's agents and processes. `live` ticks elapsed times;
 * leave it off where only counts are shown (the capsule).
 */
export function useAgents(
  thread: Thread | null | undefined,
  tasks: readonly RuntimeTask[],
  { active = true, live = false } = {},
): AgentsModel & { children: Thread[] } {
  const children = useChildThreads(thread, active);
  const waits = useThreadWaits();
  const running = tasks.some((task) => ["pending", "running", "waiting", "stopping"].includes(task.status));
  const now = useNow(live && active && (running || children.length > 0));
  // Finished processes are never listed or counted (agentsListModel.ts).
  return useMemo(() => ({ ...liveProcessesOnly(agentsModel(children, tasks, now, waits)), children }), [children, tasks, now, waits]);
}

/** Finished agents start folded; the choice lasts while the app runs. */
let finishedOpen = false;

/** A row leaving (a process that ended): a short fade and settle, no bounce; the rows below close the gap. */
const leave = () => {
  "worklet";
  const timing = { duration: DURATION.exit, easing: EASE_OUT };
  return {
    initialValues: { opacity: 1, transform: [{ scale: 1 }] },
    animations: { opacity: withTiming(0, timing), transform: [{ scale: withTiming(0.98, timing) }] },
  };
};
const closeGap = LinearTransition.duration(220).easing(EASE_OUT);

/**
 * One agent or process, in the inbox row's anatomy: the harness logo (a terminal for
 * a process), the title with its age trailing, and the status line under it. The
 * highlight bleeds 12 pt past the page edge so the logo sits on it.
 */
function Row({ row, onOpen }: { row: AgentRow; onOpen: (row: AgentRow) => void }) {
  const { colors } = useTheme();
  const { status, time } = rowParts(row);
  return (
    <Tap
      label={[row.title, status, time].filter(Boolean).join(", ")}
      feedback="highlight"
      onPress={() => onOpen(row)}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 12,
        minHeight: 60,
        marginHorizontal: -12,
        paddingHorizontal: 12,
        paddingVertical: 11,
        borderRadius: radius.lg,
      }}
    >
      <View style={{ height: 22, width: 18, alignItems: "center", justifyContent: "center" }}>
        {row.provider ? (
          <ProviderMark kind={row.provider} size={18} />
        ) : (
          <Icon name={row.mono ? "terminal" : "brain.head.profile"} size={18} color={colors.secondary} />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
          <T
            variant="label"
            numberOfLines={1}
            style={[{ flex: 1 }, row.mono ? { fontFamily: MONO, fontSize: 15, letterSpacing: 0 } : { fontSize: 17, lineHeight: 22 }]}
          >
            {row.title}
          </T>
          {time ? (
            <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {time}
            </T>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <StatusGlyph phase={row.phase} size={12} animated={row.active} />
          <T
            variant="footnote"
            tone={row.phase === "failed" ? "negative" : "secondary"}
            numberOfLines={1}
            style={{ flexShrink: 1, fontVariant: ["tabular-nums"] }}
          >
            {status}
          </T>
        </View>
      </View>
    </Tap>
  );
}

/** Rows that leave with a short exit when they drop out of the list (a process that ended). */
function Rows({ rows, onOpen, reduced }: { rows: readonly AgentRow[]; onOpen: (row: AgentRow) => void; reduced: boolean }) {
  return (
    <View>
      {rows.map((row) => (
        <Animated.View key={row.key} exiting={reduced ? FadeOut.duration(DURATION.exit) : leave} layout={reduced ? undefined : closeGap}>
          <Row row={row} onOpen={onOpen} />
        </Animated.View>
      ))}
    </View>
  );
}

/**
 * Agents | Processes. The segments show only while a process runs (finished
 * processes are not listed anywhere); Agents keeps working and waiting agents
 * open and folds the finished ones. `onOpen` defaults to navigating; the sheet
 * passes one that closes itself first. Every part starts on the page's 24 pt edge.
 */
export function AgentsList({
  threadId,
  model,
  segment: requested,
  onSegment,
  onOpen,
  beforeOpen,
  onAnswer,
}: {
  threadId: string;
  model: AgentsModel & { children?: readonly Thread[] };
  segment: AgentsSegment;
  onSegment: (segment: AgentsSegment) => void;
  onOpen?: (row: AgentRow) => void;
  /** Runs before a held message's sender is opened (the sheet closes itself). */
  beforeOpen?: () => void;
  /** Leaves for the thread, whose end shows the card of the waiting agent that was tapped. Beside the thread there is nothing to leave. */
  onAnswer?: () => void;
}) {
  const waits = useThreadWaits();
  const openRow =
    onOpen ??
    ((row: AgentRow) => {
      if ("thread" in row.target) router.push({ pathname: "/thread/[id]", params: { id: row.target.thread } });
      else router.push({ pathname: "/tasks", params: { threadId, taskId: row.target.task } });
    });
  const open = (row: AgentRow) => {
    const agent = answersHere(row, waits);
    if (!agent) return openRow(row);
    summonAgentRequest(threadId, agent);
    onAnswer?.();
  };
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const waiting = useThreadHeld(threadId);
  const [showFinished, setShowFinished] = useState(finishedOpen);
  const toggleFinished = () => {
    finishedOpen = !showFinished;
    setShowFinished(finishedOpen);
  };
  const segments = agentsSegments(model);
  const segment = shownSegment(model, requested);
  const processes = model.processes.filter((row) => row.active);
  // Agents at work in a sandbox stand under it; everyone else, and whoever waits on the reader, keeps the usual groups.
  const boxed = useSandboxAgents(threadId, model.children);
  const now = useNow(!!boxed);
  const boxRows = useMemo(() => (boxed ? sandboxRows(boxed.groups, now, waits) : []), [boxed, now, waits]);
  const { needsYou, working, boxes, finished } = agentGroups(model.agents, boxRows);
  const groups =
    segment === "processes"
      ? [{ key: "running", title: "Running", rows: processes }]
      : [
          { key: "needs", title: "Needs you", rows: needsYou },
          { key: "running", title: "Running", rows: working },
        ];
  const headerIcon = (key: string) =>
    key === "needs" ? (
      <AttentionDot box={13} />
    ) : (
      <StatusGlyph phase="working" size={12} animated />
    );
  let first = !segments.length && !(segment === "agents" && (waiting.held.length || boxed));
  const isFirst = () => {
    const value = first;
    first = false;
    return value;
  };
  return (
    <View>
      {segments.length ? (
        <View style={{ marginBottom: 4 }}>
          <Segmented
            label="Show"
            value={segment}
            onChange={onSegment}
            options={segments.map(({ value, count: n }) => ({
              value,
              icon: value === "agents" ? ("person.2" as const) : ("terminal" as const),
              label: `${value === "agents" ? "Agents" : "Processes"} ${n}`,
              spoken: value === "agents" ? count(n, "agent", "agents") : `${count(n, "process", "processes")} running`,
            }))}
          />
        </View>
      ) : null}
      {/* Held messages wait at the top of Agents: the capsule's badge opens the sheet here. */}
      {segment === "agents" && <HeldSection {...waiting} senders={model.children} beforeOpen={beforeOpen} />}
      {segment === "agents" && boxed && <SandboxAgentsHead threadId={threadId} agents={boxed} />}
      {groups
        .filter((group) => group.rows.length)
        .map((group) => (
          <Fragment key={group.key}>
            <SectionHeader title={group.title} count={group.rows.length} leading={headerIcon(group.key)} first={isFirst()} />
            <Rows rows={group.rows} onOpen={open} reduced={reduced} />
          </Fragment>
        ))}
      {segment === "agents" &&
        boxes.map((box) => (
          <Fragment key={box.key}>
            <SectionHeader
              title={box.title}
              leading={box.service ? <ServiceTile service={box.service} size={16} /> : <StatusGlyph phase="queued" size={12} />}
              first={isFirst()}
            />
            <Rows rows={box.rows} onOpen={open} reduced={reduced} />
          </Fragment>
        ))}
      {segment === "agents" && finished.length ? (
        <>
          <SectionHeader
            title="Finished"
            count={finished.length}
            leading={<Icon name="checkmark" size={13} color={colors.secondary} />}
            open={showFinished}
            onToggle={toggleFinished}
            first={isFirst()}
          />
          {showFinished ? <Rows rows={finished} onOpen={open} reduced={reduced} /> : null}
        </>
      ) : null}
      {segment === "agents" && !model.agents.length && !boxed && !waiting.held.length && (
        <Empty icon="person.2" title="No agents yet" detail="Agents this thread delegates to or starts appear here." />
      )}
    </View>
  );
}

/**
 * One row standing in for a running thread's live processes ("3 processes
 * running ›"). Finished processes fold into the turn's step group; this row
 * opens the sheet on Processes. Renders nothing when none run.
 */
export function RunningProcessesRow({ threadId, tasks }: { threadId: string; tasks: readonly RuntimeTask[] }) {
  const { colors } = useTheme();
  const running = tasks.filter(
    (task) => task.kind !== "agent" && ["pending", "running", "waiting", "stopping"].includes(task.status),
  ).length;
  if (!running) return null;
  return (
    <Tap
      label={`${count(running, "process", "processes")} running. Open processes`}
      feedback="highlight"
      onPress={() => openAgents(threadId, "processes")}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 36,
        paddingHorizontal: space.sm,
        borderRadius: radius.sm,
        alignSelf: "flex-start",
      }}
    >
      <StatusGlyph phase="working" size={14} animated />
      <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }}>
        {count(running, "process", "processes")} running
      </T>
      <Icon name="chevron.right" size={12} color={colors.muted} />
    </Tap>
  );
}
