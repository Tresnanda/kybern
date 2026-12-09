// The pieces of a schedule's page (`app/schedule.tsx`): the card that says what happens next, the day pills, the next runs and
// the past runs. Words come from the shared `scheduleFormat.ts`, so the phone says what the desktop says.
import { useEffect, useState } from "react";
import { View } from "react-native";
import { countdown, daysCaption, fullWhen, outcomeLabel, whenLabel, DAY_NAMES } from "../../../../packages/kybern-client/src/scheduleFormat.ts";
import type { ScheduleRun } from "../../../../packages/kybern-client/src/types";
import { loadRuns, openScheduleThread, type ListedSchedule } from "../state/schedules";
import { runThread } from "../state/schedulesModel";
import { problemFor } from "../state/runtime";
import { ErrorBanner } from "../ui/Problem";
import { InsetGroup, ListRow, SectionHeader } from "../ui/List";
import { haptics } from "../ui/haptics";
import { Empty, Icon, T, Tap, type IconName } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";

/** The current time, moved on twice a minute, for countdowns. */
function useMinute(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const handle = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(handle);
  }, []);
  return now;
}

export type SummaryTone = "on" | "paused" | "failed" | "offline";

/** What happens next: the next run with a countdown, then how often, where and what a sleeping computer means. */
export function ScheduleSummary({ headline, detail, next, tone }: { headline: string; detail: string; next: string | null; tone: SummaryTone }) {
  const { colors } = useTheme();
  const now = useMinute();
  const until = next ? countdown(next, now) : null;
  const icon: IconName = tone === "paused" ? "pause.circle" : tone === "failed" ? "exclamationmark.circle" : tone === "offline" ? "wifi.slash" : "clock";
  const tint = tone === "failed" ? colors.negative : tone === "on" ? colors.accent : colors.secondary;
  return (
    <View
      accessible
      accessibilityLabel={[headline, until, detail].filter(Boolean).join(". ")}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.card }}
    >
      <View style={{ paddingTop: 1 }}>
        <Icon name={icon} size={22} color={tint} />
      </View>
      <View style={{ flex: 1, gap: space.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.sm }}>
          <T variant="rowTitle">{headline}</T>
          {until ? (
            <T variant="label" tone="accent">
              {until}
            </T>
          ) : null}
        </View>
        <T variant="footnote" tone="secondary">
          {detail}
        </T>
      </View>
    </View>
  );
}

const LETTERS = ["S", "M", "T", "W", "T", "F", "S"];
const PILL = 40;

/** The seven days as round pills: tap to add or drop one. Under them, what the chosen days amount to ("Every weekday"). */
export function DayPills({ days, onChange }: { days: readonly number[]; onChange: (days: number[]) => void }) {
  const { colors } = useTheme();
  const caption = daysCaption(days);
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {LETTERS.map((letter, day) => {
          const on = days.includes(day);
          return (
            <Tap
              key={day}
              label={DAY_NAMES[day]!}
              selected={on}
              hitSlop={2}
              onPress={() => {
                haptics.select();
                onChange(on ? days.filter((d) => d !== day) : [...days, day].sort());
              }}
              style={{ width: PILL, height: PILL, minWidth: 0, minHeight: PILL, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: on ? colors.accent : colors.raised }}
            >
              <T variant="label" tone={on ? "onAccent" : "secondary"}>
                {letter}
              </T>
            </Tap>
          );
        })}
      </View>
      <T variant="footnote" tone={days.length ? "secondary" : "warning"}>
        {caption}
      </T>
    </View>
  );
}

/** The next runs under the timing, or why the timing isn't valid. */
export function NextRuns({ times, error }: { times: string[] | null; error?: string | null }) {
  if (error)
    return (
      <T variant="footnote" tone="negative">
        {error}
      </T>
    );
  if (!times) return null;
  if (!times.length)
    return (
      <T variant="footnote" tone="negative">
        That time has passed. Pick one in the future.
      </T>
    );
  return (
    <T variant="footnote" tone="secondary" accessibilityLabel={`Next runs: ${times.slice(0, 3).map(fullWhen).join(", ")}`}>
      Next: {times.slice(0, 3).map((iso) => whenLabel(iso)).join(" · ")}
    </T>
  );
}

const RUN_ICON: Record<ScheduleRun["outcome"], IconName> = {
  started: "checkmark.circle",
  failed: "exclamationmark.circle",
  skipped: "minus.circle",
  starting: "clock",
};

/** The schedule's past runs: when, how it started (scheduled, late, run now), how it went, and its thread. */
export function PastRuns({ schedule }: { schedule: ListedSchedule }) {
  const { colors } = useTheme();
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null);
  const [error, setError] = useState<ReturnType<typeof problemFor> | null>(null);
  // Every change to the schedule (a run started or finished) reads the runs again.
  useEffect(() => {
    let live = true;
    loadRuns(schedule)
      .then((next) => {
        if (!live) return;
        setRuns(next);
        setError(null);
      })
      .catch((e) => {
        if (live) setError(problemFor(e, "load the past runs", { machineId: schedule.holder }));
      });
    return () => {
      live = false;
    };
    // The schedule object changes with every read; its run is what says the history changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule.holder, schedule.id, schedule.last_run?.id, schedule.last_run?.outcome]);
  return (
    <View>
      <SectionHeader title="Past runs" count={runs?.length || undefined} />
      {error ? <ErrorBanner error={error} /> : null}
      {runs && !runs.length ? <Empty variant="inline" title="No runs yet." /> : null}
      {runs?.length ? (
        <InsetGroup>
          {runs.map((run) => {
            const thread = runThread(run, schedule.holder);
            const tint = run.outcome === "started" ? colors.positive : run.outcome === "failed" ? colors.negative : colors.secondary;
            return (
              <ListRow
                key={run.id}
                title={outcomeLabel(run)}
                subtitle={[fullWhen(run.started_at), run.outcome === "failed" ? run.machine_name : (run.reason ?? run.machine_name)].filter(Boolean).join(" · ")}
                subtitleLines={3}
                warning={run.outcome === "failed" && run.reason ? run.reason : undefined}
                leading={<Icon name={RUN_ICON[run.outcome]} size={20} color={tint} />}
                chevron={!!thread}
                label={`${outcomeLabel(run)}, ${fullWhen(run.started_at)}${thread ? ". Opens the thread" : ""}`}
                onPress={thread ? () => openScheduleThread(thread.threadId, thread.machineId) : undefined}
              />
            );
          })}
        </InsetGroup>
      ) : null}
    </View>
  );
}
