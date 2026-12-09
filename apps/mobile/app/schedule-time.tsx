import { useMemo } from "react";
import { View } from "react-native";
import { localParts, timeOf } from "../../../packages/kybern-client/src/scheduleDraft.ts";
import { dayItemsFor, hourItems, joinTime, minuteItems, onceAt, splitTime, twelveHourClock } from "../src/state/scheduleTime";
import { patchDraft, useEditing } from "../src/state/scheduleEdit";
import { FitSheet } from "../src/ui/glass/PageChrome";
import { Wheel } from "../src/ui/Wheel";

/** The time of day a schedule runs at, or the date and time of a one-time one: wheels that change the draft as they turn. */
export default function ScheduleTimeScreen() {
  const editing = useEditing();
  const timing = editing?.draft.timing;
  const twelve = useMemo(twelveHourClock, []);
  const once = timing?.kind === "once";
  const time = timing ? timeOf(timing) : "09:00";
  const parts = splitTime(time, twelve);
  const date = timing?.kind === "once" ? localParts(timing.at).date : "";
  const days = useMemo(() => (once ? dayItemsFor(date) : []), [once, date]);
  const hours = useMemo(() => hourItems(twelve), [twelve]);
  const minutes = useMemo(minuteItems, []);

  const setTime = (next: Partial<typeof parts>) => {
    if (!timing) return;
    const value = joinTime({ ...parts, ...next }, twelve);
    if (timing.kind === "daily" || timing.kind === "weekly") patchDraft({ timing: { ...timing, time: value } });
    else if (timing.kind === "once") {
      const at = onceAt(date, value);
      if (at) patchDraft({ timing: { kind: "once", at } });
    }
  };
  const setDate = (next: string) => {
    if (timing?.kind !== "once") return;
    const at = onceAt(next, time);
    if (at) patchDraft({ timing: { kind: "once", at } });
  };

  return (
    <FitSheet title={once ? "Date and time" : "Time"} doneLabel="Close time picker">
      <View style={{ flexDirection: "row", gap: 8, paddingTop: 4, paddingBottom: 8 }}>
        {once ? <Wheel label="Date" items={days} value={date} onChange={setDate} /> : null}
        <Wheel label="Hour" items={hours} value={parts.hour} onChange={(hour) => setTime({ hour })} width={once ? 56 : undefined} />
        <Wheel label="Minute" items={minutes} value={parts.minute} onChange={(minute) => setTime({ minute })} width={once ? 56 : undefined} />
        {twelve ? (
          <Wheel
            label="Morning or afternoon"
            items={[
              { value: "am", label: "AM" },
              { value: "pm", label: "PM" },
            ]}
            value={parts.pm ? "pm" : "am"}
            onChange={(period) => setTime({ pm: period === "pm" })}
            width={once ? 56 : undefined}
          />
        ) : null}
      </View>
    </FitSheet>
  );
}
