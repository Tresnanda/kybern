// The pieces of the schedule screens (`app/schedules.tsx`, `app/schedule.tsx`): a row's on/paused toggle, the day chips, the
// next runs under the timing and the past runs. Words come from the shared `scheduleFormat.ts`, so the phone says what the
// desktop says.
import { useEffect, useState } from "react";
import { View } from "react-native";
import { DAY_NAMES, fullWhen, nextRunsLine, outcomeLabel, whenLabel } from "../../../../packages/kybern-client/src/scheduleFormat.ts";
import type { ScheduleRun } from "../../../../packages/kybern-client/src/types";
import { loadRuns, openScheduleThread, setScheduleEnabled, type ListedSchedule } from "../state/schedules";
import { runThread } from "../state/schedulesModel";
import { problemFor } from "../state/runtime";
import { ErrorBanner } from "../ui/Problem";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../ui/List";
import { haptics } from "../ui/haptics";
import { Toggle } from "../ui/Toggle";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { radius, useTheme } from "../ui/theme";

/** A row's on/paused switch. It flips at once and settles on what the machine answers (a failure flips it back with a toast). */
export function ScheduleToggle({ schedule, name }: { schedule: ListedSchedule; name: string }) {
  const [pending, setPending] = useState<boolean | null>(null);
  const value = pending ?? schedule.enabled;
  return (
    <Toggle
      accessibilityLabel={`Run ${name}`}
      value={value}
      onValueChange={(on) => {
        haptics.select();
        setPending(on);
        void setScheduleEnabled(schedule, on).finally(() => setPending(null));
      }}
    />
  );
}

const LETTERS = ["S", "M", "T", "W", "T", "F", "S"];
const CHIP = 32;

/** The seven days as 32 pt circles, the chosen ones filled: tap to add or drop one. With none chosen, it says to pick one. */
export function DayChips({ days, onChange, disabled }: { days: readonly number[]; onChange: (days: number[]) => void; disabled?: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {LETTERS.map((letter, day) => {
          const on = days.includes(day);
          return (
            <Tap
              key={day}
              label={DAY_NAMES[day]!}
              selected={on}
              disabled={disabled}
              hitSlop={6}
              onPress={() => {
                haptics.select();
                onChange(on ? days.filter((d) => d !== day) : [...days, day].sort());
              }}
              style={{ width: CHIP, height: CHIP, minWidth: 0, minHeight: CHIP, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: on ? colors.prominent : colors.raised }}
            >
              <T variant="caption" tone={on ? "onProminent" : "secondary"} style={{ fontWeight: "600" }}>
                {letter}
              </T>
            </Tap>
          );
        })}
      </View>
      {days.length ? null : (
        <T variant="footnote" tone="warning">
          Pick at least one day
        </T>
      )}
    </View>
  );
}

/** Under the timing: the next runs in one line, or why the timing isn't valid. */
export function NextRuns({ times, error }: { times: string[] | null; error?: string | null }) {
  if (error)
    return (
      <T variant="footnote" tone="negative" style={{ paddingTop: 8 }}>
        {error}
      </T>
    );
  if (!times) return null;
  if (!times.length)
    return (
      <T variant="footnote" tone="negative" style={{ paddingTop: 8 }}>
        That time has passed. Pick one in the future.
      </T>
    );
  return <SectionFooter>{nextRunsLine(times)}</SectionFooter>;
}

const RUN_ICON: Record<ScheduleRun["outcome"], IconName> = {
  started: "checkmark.circle",
  failed: "exclamationmark.circle",
  skipped: "minus.circle",
  starting: "clock",
};

/** The schedule's past runs: when, how it went (and why, when it failed), and its thread. */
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
      <SectionHeader title="Past runs" />
      {error ? <ErrorBanner error={error} /> : null}
      {runs && !runs.length ? <SectionFooter>No runs yet.</SectionFooter> : null}
      {runs?.length ? (
        <InsetGroup>
          {runs.map((run) => {
            const thread = runThread(run, schedule.holder);
            const tint = run.outcome === "started" ? colors.positive : run.outcome === "failed" ? colors.negative : colors.muted;
            const outcome = outcomeLabel(run);
            return (
              <ListRow
                key={run.id}
                title={whenLabel(run.started_at)}
                subtitle={outcome}
                warning={run.outcome === "failed" && run.reason ? run.reason : undefined}
                leading={<Icon name={RUN_ICON[run.outcome]} size={20} color={tint} />}
                chevron={!!thread}
                label={`${outcome}, ${fullWhen(run.started_at)}${thread ? ". Opens the thread" : ""}`}
                onPress={thread ? () => openScheduleThread(thread.threadId, thread.machineId) : undefined}
              />
            );
          })}
        </InsetGroup>
      ) : null}
    </View>
  );
}
