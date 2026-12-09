import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { onlyFullAccess } from "../../../packages/kybern-client/src/permissionModes";
import { findModel, triggerTraits } from "../../../packages/kybern-client/src/models";
import { missedDefault, parseDraftParam, scheduleTitle, timingFor, firstLine } from "../../../packages/kybern-client/src/scheduleDraft.ts";
import { clockLabel, fullWhen, presetOf, summaryParts, type Preset } from "../../../packages/kybern-client/src/scheduleFormat.ts";
import { homeFor, listKey } from "../../../packages/kybern-client/src/scheduleHomes.ts";
import { scheduleProposalAnswer } from "../../../packages/kybern-client/src/scheduleTools.ts";
import type { PermissionMode, ScheduleDraft } from "../../../packages/kybern-client/src/types";
import { DayPills, NextRuns, PastRuns, ScheduleSummary } from "../src/features/ScheduleParts";
import { MODE_ICON, permissionChoices } from "../src/features/ComposerControls";
import { scheduleMenuItems } from "../src/features/scheduleActions";
import { pillModelName, effortLabel } from "../src/features/modelPickerModel";
import { getDraft } from "../src/state/draft";
import { useProviders } from "../src/state/machineProviders";
import { isFreeChatProject, providerDisplayName } from "../src/state/protocol";
import { machineHub, problemFor, respondApproval, threadMachine, useMachineView } from "../src/state/runtime";
import { editingNow, patchDraft, setEditing, startEditing, stopEditing, useEditing } from "../src/state/scheduleEdit";
import { createSchedule, machinesNow, machinesThatStayOn, moveSchedule, openScheduleThread, previewTiming, runScheduleNow, saveSchedule, useSchedulesFeed, useSchedulesState } from "../src/state/schedules";
import { agentMachine, draftOf, moveTarget, openableThread, projectCopiesOf, parseComputersParam, proposalAnswerDraft, proposalLink, proposalZone, runsOnChoices } from "../src/state/schedulesModel";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
import { InsetGroup, ListRow, SectionHeader } from "../src/ui/List";
import { ErrorBanner } from "../src/ui/Problem";
import { Segmented } from "../src/ui/Segmented";
import { Toggle } from "../src/ui/Toggle";
import { Button, Empty, Field, Group, T } from "../src/ui/primitives";
import { ProviderMark } from "../src/ui/ProviderMark";
import { space, useTheme } from "../src/ui/theme";
import type { MenuItem } from "../src/ui/menuModel";

const LIVE = new Set(["online", "relaying", "needs-update"]);

type Segment = "days" | "hours" | "once";
const SEGMENTS: { value: Segment; label: string }[] = [
  { value: "days", label: "Days" },
  { value: "hours", label: "Hours" },
  { value: "once", label: "Once" },
];
const segmentOf = (preset: Preset): Segment => (preset === "every_hours" ? "hours" : preset === "once" ? "once" : "days");

const THREAD_CHOICES: { value: ScheduleDraft["thread_policy"]; title: string; detail: string }[] = [
  { value: "new_each", title: "Starts a new thread", detail: "Each run is its own thread you can open." },
  { value: "continue", title: "Adds to one thread", detail: "Every run continues the same conversation." },
  { value: "fresh_session", title: "Adds to one thread, new session", detail: "Every run starts fresh, without the earlier runs’ context." },
];
const MISSED_CHOICES: { value: ScheduleDraft["missed"]; title: string; detail: string }[] = [
  { value: "run_once", title: "Run once when possible", detail: "Runs missed while the computer was off become one late run." },
  { value: "skip", title: "Skip that run", detail: "Wait for the next time instead." },
];

/** A schedule's page: what it asks, when it runs, where, and which agent runs it, one button to save, and its past runs. */
export default function ScheduleScreen() {
  const params = useLocalSearchParams<{ key?: string; draft?: string; proposal?: string; thread?: string; computers?: string }>();
  const { key } = params;
  useSchedulesFeed();
  const { colors } = useTheme();
  const view = useMachineView();
  const loaded = useSchedulesState((s) => s.loaded);
  const schedule = useSchedulesState((s) => (key ? (s.schedules[key] ?? null) : null));
  const editing = useEditing();
  const session = useRef(key ?? `new:${Date.now()}`).current;
  const copies = useMemo(() => projectCopiesOf(view.projects), [view.projects]);
  const machines = useMemo(() => view.machines.map((m) => ({ machineId: m.machineId, name: m.name, live: LIVE.has(m.status) })), [view.machines]);
  const projects = useMemo(() => view.projects.filter((p) => !isFreeChatProject(p.primary.project.id)), [view.projects]);
  // An agent's proposal opened from its card: saving answers that card with the edited draft instead of creating a schedule.
  const proposal = !key && params.proposal && params.thread ? { approvalId: params.proposal, threadId: params.thread } : null;
  const askerId = proposal ? (threadMachine(proposal.threadId) ?? machineHub().homeMachineId ?? machines[0]?.machineId ?? "") : "";
  const proposedComputers = useMemo(() => parseComputersParam(params.computers), [params.computers]);
  const asker = { machineId: askerId, name: machines.find((m) => m.machineId === askerId)?.name ?? askerId, live: true };

  // ---- the draft: the schedule's own, or a new one (prefilled by a link's `draft` param) ----
  const existing = !!key;
  useEffect(() => {
    if (editingNow()?.key === session) return;
    const m = machinesNow();
    if (existing) {
      if (!schedule) return;
      const draft = draftOf(schedule, copies, machines, m);
      startEditing({ key: session, draft, preset: presetOf(draft.timing), saved: draft, holder: schedule.holder });
      return;
    }
    const linked0 = parseDraftParam(params.draft);
    const fromLink = proposal ? proposalLink(linked0, asker, copies) : linked0;
    const last = getDraft();
    const home = machineHub().homeMachineId ?? machines[0]?.machineId ?? "";
    const timing = fromLink.timing ?? { kind: "weekly" as const, days: [1, 2, 3, 4, 5], time: "09:00" };
    const linked = fromLink.machine;
    const draft: ScheduleDraft = {
      name: fromLink.name ?? "",
      prompt: fromLink.prompt ?? "",
      project_id: fromLink.project_id ?? projects[0]?.primary.project.id ?? "",
      provider: fromLink.provider ?? { kind: last.provider, instance: last.instance || "default" },
      model: fromLink.model ?? null,
      effort: fromLink.effort ?? null,
      permission_mode: fromLink.permission_mode ?? last.permission ?? "supervised",
      // The phone is no computer: "this computer" in a link is the computer the phone is at.
      machine: !linked || linked.kind === "home" ? { kind: "fixed", machine_id: home, name: machines.find((x) => x.machineId === home)?.name ?? home } : linked,
      timing,
      time_zone: fromLink.time_zone ?? "",
      thread_policy: fromLink.thread_policy ?? "new_each",
      missed: fromLink.missed ?? missedDefault(timing.kind),
      enabled: true,
    };
    startEditing({ key: session, draft, preset: presetOf(timing), saved: null });
    // The page starts once, when what it needs is known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existing, !!schedule, projects.length > 0]);
  useEffect(() => () => stopEditing(session), [session]);

  // A schedule saved elsewhere (paused, resumed, moved on by a run) replaces the form while it still shows what was opened.
  const updated = schedule ? `${schedule.updated_at}|${schedule.enabled}|${schedule.holder}` : "";
  useEffect(() => {
    const now = editingNow();
    if (!schedule || !now || now.key !== session) return;
    const next = draftOf(schedule, copies, machines, machinesNow());
    const untouched = JSON.stringify(now.draft) === JSON.stringify(now.saved);
    setEditing(untouched ? { draft: next, saved: next, preset: presetOf(next.timing) } : { saved: next });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updated]);

  const draft = editing?.key === session ? editing.draft : null;
  const preset = editing?.preset ?? "weekdays";
  const dirty = !!draft && (!editing?.saved || JSON.stringify(editing.saved) !== JSON.stringify(draft));

  // ---- the next runs: from the machine, or why the timing isn't valid ----
  const [preview, setPreview] = useState<{ times: string[]; error?: string | null } | null>(null);
  const timingKey = JSON.stringify([draft?.timing, draft?.time_zone]);
  const previewOn = draft ? agentMachine(draft.machine, editing?.holder, machineHub().homeMachineId) : undefined;
  useEffect(() => {
    if (!draft) return;
    let live = true;
    const handle = setTimeout(
      () => {
        previewTiming(draft.timing, draft.time_zone, previewOn)
          .then((result) => live && setPreview(result))
          .catch(() => live && setPreview(null));
      },
      draft.timing.kind === "cron" ? 250 : 0,
    );
    return () => {
      live = false;
      clearTimeout(handle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timingKey]);

  // ---- the agent ----
  const runsOn = draft ? agentMachine(draft.machine, editing?.holder, machineHub().homeMachineId) : undefined;
  const runsLive = machines.some((m) => m.machineId === runsOn && m.live);
  const source = useMemo(() => (runsOn ? { machineId: runsOn, reachable: runsLive } : undefined), [runsOn, runsLive]);
  const providers = useProviders(source);
  const status = providers.find((p) => p.kind === draft?.provider.kind);
  const catalog = status?.models ?? [];
  const current = draft?.model ? findModel(catalog, draft.model) : catalog.find((m) => m.is_default);
  const traits = triggerTraits(current, draft?.model ?? undefined);
  const effort = draft?.effort ?? current?.default_effort ?? null;
  const permission: PermissionMode = draft ? (onlyFullAccess(status ?? draft.provider.kind) ? "full-access" : (draft.permission_mode ?? "supervised")) : "supervised";

  // ---- saving ----
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ReturnType<typeof problemFor> | string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const patch = (next: Partial<ScheduleDraft>) => {
    setError(null);
    patchDraft(next);
  };
  const choose = (next: Preset) => {
    if (!draft) return;
    setEditing({ preset: next });
    const timing = timingFor(next, draft.timing);
    patch({ timing, ...(schedule ? {} : { missed: missedDefault(timing.kind) }) });
  };
  const timingError = preview?.error ?? null;
  const save = async () => {
    if (!draft || saving) return;
    if (!draft.prompt.trim()) return setError("Write what the agent should do each time.");
    if (!draft.project_id) return setError("Choose a project for this schedule.");
    setSaving(true);
    setError(null);
    try {
      const body = { ...draft, permission_mode: permission };
      if (proposal) {
        const answer = proposalAnswerDraft({ draft: body, proposedProject: parseDraftParam(params.draft).project_id, keeper: asker, projects: copies, m: machinesNow() });
        if (!answer.ok) return setError(answer.reason);
        await respondApproval({ id: proposal.approvalId, thread_id: proposal.threadId }, scheduleProposalAnswer(answer.draft));
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        router.back();
        return;
      }
      const done = schedule ? await saveSchedule(schedule, body) : await createSchedule(body);
      if (!done.ok) return setError(done.reason);
      if (schedule) {
        const saved = draftOf(done.schedule, copies, machines, machinesNow());
        setEditing({ draft: saved, saved, preset: presetOf(saved.timing) });
      } else router.replace({ pathname: "/schedule", params: { key: listKey(done.schedule.holder, done.schedule.id) } });
    } catch (e) {
      setError(problemFor(e, schedule ? "save the schedule" : proposal ? "approve the schedule" : "create the schedule", { machineId: schedule?.holder ?? (proposal ? askerId : undefined) }));
    } finally {
      setSaving(false);
    }
  };

  // ---- the summary ----
  const here = machinesNow();
  const nameOf = (id: string | null | undefined) => machines.find((m) => m.machineId === id)?.name ?? "that machine";
  const machineChanged = !schedule || !!draft && JSON.stringify(draft.machine) !== JSON.stringify(draftOf(schedule, copies, machines, here).machine);
  const keeperId = schedule && !machineChanged ? schedule.holder : draft ? homeFor(draft.machine, schedule?.holder, here) : "";
  const runsOnId = draft?.machine.kind === "fixed" ? draft.machine.machine_id : null;
  const keeper = keeperId && runsOnId && keeperId === runsOnId ? undefined : keeperId ? nameOf(keeperId) : undefined;
  const projectName = draft ? projects.find((p) => p.primary.project.id === draft.project_id)?.name : undefined;
  const next = dirty || !schedule ? (preview?.times[0] ?? null) : (schedule.next_run_at ?? null);
  const parts = draft && !timingError ? summaryParts({ draft, machine: draft.machine.kind === "fixed" ? nameOf(draft.machine.machine_id) : "this computer", keeper, projectName, next, creating: !schedule, phone: true }) : null;
  const lastFailed = schedule?.last_run?.outcome === "failed" ? schedule.last_run : null;
  const holderName = schedule ? nameOf(schedule.holder) : "";

  // A schedule kept where its own machine could keep it, or "any computer" on one that sleeps: offer a move.
  const [stayOn, setStayOn] = useState<string[]>([]);
  const askStayOn = !!schedule && !dirty && !schedule.unavailable && draft?.machine.kind === "any";
  useEffect(() => {
    if (!askStayOn) return setStayOn([]);
    let live = true;
    void machinesThatStayOn().then((ids) => live && setStayOn(ids));
    return () => {
      live = false;
    };
  }, [askStayOn]);
  const offer = schedule && !dirty ? moveTarget({ schedule, m: here, online: (id) => machines.some((m) => m.machineId === id && m.live), alwaysOn: stayOn }) : null;
  const [moving, setMoving] = useState(false);
  const move = async () => {
    if (!schedule || !offer || moving) return;
    setMoving(true);
    try {
      await moveSchedule(schedule, offer);
    } catch (e) {
      setError(problemFor(e, "move the schedule", { machineId: schedule.holder }));
    } finally {
      setMoving(false);
    }
  };

  // ---- the page ----
  const title = schedule ? scheduleTitle(schedule) : proposal ? "Approve schedule" : "New schedule";
  const menu = schedule ? scheduleMenuItems(schedule, { edit: false, afterDelete: () => router.back() }) : [];
  if (existing && loaded && !schedule && !draft)
    return (
      <PageChrome title="Schedule">
        <ChromePage>
          <Empty icon="calendar.badge.clock" title="This schedule was deleted" detail="It no longer exists on any of your computers." action={{ title: "Close", onPress: () => router.back() }} />
        </ChromePage>
      </PageChrome>
    );
  if (!draft)
    return (
      <PageChrome title={title}>
        <ChromePage>{null}</ChromePage>
      </PageChrome>
    );

  const unavailable = !!schedule?.unavailable;
  const runs = runsOnChoices(machines).filter((c) => machines.length > 1 || c.machine.kind !== "any");
  const runsOnLabel = draft.machine.kind === "any" ? "Any online computer" : nameOf(draft.machine.kind === "fixed" ? draft.machine.machine_id : (editing?.holder ?? runsOn));
  const runsOnItems: MenuItem[] = runs.map((c) => ({
    title: c.title,
    subtitle: c.detail,
    icon: c.machine.kind === "any" ? "globe" : "laptopcomputer",
    checked: JSON.stringify(c.machine) === JSON.stringify(draft.machine) || (c.machine.kind === "fixed" && draft.machine.kind === "fixed" && c.machine.machine_id === draft.machine.machine_id),
    onPress: () => {
      // A proposal whose card gave each computer's zone takes the zone of the computer chosen.
      const zone = proposal && proposedComputers.length ? proposalZone(c.machine, askerId, proposedComputers, machinesNow()) : null;
      patch({ machine: c.machine, ...(zone ? { time_zone: zone } : {}) });
    },
  }));
  const projectItems: MenuItem[] = projects.map((p) => ({ title: p.name, icon: "folder", checked: p.primary.project.id === draft.project_id, onPress: () => patch({ project_id: p.primary.project.id }) }));
  const modes = permissionChoices(draft.provider.kind).filter((m) => !status || status.supported_permission_modes.includes(m.value));
  const permissionItems: MenuItem[] = modes.map((m) => ({ title: m.label, subtitle: m.detail, icon: MODE_ICON[m.value], checked: permission === m.value, onPress: () => patch({ permission_mode: m.value }) }));
  const locked = onlyFullAccess(status ?? draft.provider.kind);
  const timing = draft.timing;
  const hoursText = timing.kind === "every_hours" ? String(timing.hours) : "";

  return (
    <PageChrome
      title={title}
      titleAfter={60}
      actions={[menu.length ? { menu, label: "Schedule actions", title } : null]}
    >
      <ChromePage>
        <Field
          label="Name"
          hideLabel
          value={draft.name}
          placeholder={firstLine(draft.prompt) || "Schedule name"}
          onChangeText={(name) => patch({ name: name.replace(/\n/g, "") })}
          editable={!unavailable}
          returnKeyType="done"
          style={{ fontSize: 22, fontWeight: "700" }}
        />
        <View style={{ height: space.lg }} />

        {schedule && parts ? (
          <View style={{ marginBottom: space.lg }}>
            <ScheduleSummary {...parts} tone={unavailable ? "offline" : !draft.enabled ? "paused" : lastFailed ? "failed" : "on"} />
          </View>
        ) : null}
        {unavailable ? (
          <T variant="footnote" tone="secondary" style={{ marginBottom: space.lg }}>
            {`This schedule is kept on ${holderName}. You can change it when ${holderName} is back.`}
          </T>
        ) : null}
        {offer ? (
          <Group>
            <InsetGroup>
              <ListRow
                title={draft.machine.kind === "any" ? `${nameOf(offer)} stays on` : `Let ${nameOf(offer)} keep the timer`}
                subtitle={`Then it runs even while ${holderName} sleeps.`}
                subtitleLines={2}
                leading="laptopcomputer"
                trailing={<Button role="tinted" size="small" busy={moving} onPress={() => void move()}>{`Move to ${nameOf(offer)}`}</Button>}
              />
            </InsetGroup>
          </Group>
        ) : null}
        {lastFailed && schedule ? (
          <Group>
            <InsetGroup>
              <ListRow
                title={lastFailed.thread_id ? "The last run failed" : "The last run didn’t start"}
                subtitle={lastFailed.reason ?? (lastFailed.thread_id ? "Open its thread to see why." : "Try again, or check the agent and the computer it runs on.")}
                subtitleLines={4}
                leading="exclamationmark.circle"
                trailing={
                  <View style={{ flexDirection: "row", gap: space.xs }}>
                    {openableThread(schedule) ? (
                      <Button role="plain" size="small" onPress={() => { const t = openableThread(schedule)!; openScheduleThread(t.threadId, t.machineId); }}>
                        Open thread
                      </Button>
                    ) : null}
                    <Button role="tinted" size="small" onPress={() => void runScheduleNow(schedule, scheduleTitle(schedule))}>
                      Try again
                    </Button>
                  </View>
                }
              />
            </InsetGroup>
          </Group>
        ) : null}

        <Group title="What should the agent do each time?">
          <Field
            label="What should the agent do each time?"
            hideLabel
            value={draft.prompt}
            placeholder="Check last night’s CI runs and open an issue for each new failure"
            onChangeText={(prompt) => patch({ prompt })}
            editable={!unavailable}
            multiline
            style={{ minHeight: 110, textAlignVertical: "top" }}
          />
        </Group>

        <Group title="When">
          {preset === "cron" ? (
            <Field
              label="Cron line"
              value={timing.kind === "cron" ? timing.expr : ""}
              placeholder="30 9 * * 1-5"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!unavailable}
              error={timingError ?? undefined}
              onChangeText={(expr) => patch({ timing: { kind: "cron", expr } })}
              style={{ fontFamily: "monospace" }}
            />
          ) : (
            <View style={{ gap: space.md }}>
              <Segmented compact label="Repeat" options={SEGMENTS} value={segmentOf(preset)} onChange={(value) => !unavailable && choose(value === "hours" ? "every_hours" : value === "once" ? "once" : "weekdays")} />
              {timing.kind === "daily" || timing.kind === "weekly" ? (
                <>
                  <InsetGroup>
                    <ListRow title="Time" leading="clock" value={clockLabel(timing.time)} valueMenu={undefined} chevron disabled={unavailable} onPress={() => router.push("/schedule-time")} />
                  </InsetGroup>
                  <DayPills
                    days={timing.kind === "daily" ? [0, 1, 2, 3, 4, 5, 6] : timing.days}
                    onChange={(days) => !unavailable && patch({ timing: days.length === 7 ? { kind: "daily", time: timing.time } : { kind: "weekly", days, time: timing.time } })}
                  />
                </>
              ) : null}
              {timing.kind === "every_hours" ? (
                <Field
                  label="Hours between runs"
                  value={hoursText}
                  keyboardType="number-pad"
                  editable={!unavailable}
                  onChangeText={(text) => {
                    const hours = Number(text.replace(/\D/g, ""));
                    if (hours >= 1 && hours <= 168) patch({ timing: { ...timing, hours } });
                  }}
                />
              ) : null}
              {timing.kind === "once" ? (
                <InsetGroup>
                  <ListRow title="Date and time" leading="calendar.badge.clock" value={fullWhen(timing.at)} chevron disabled={unavailable} onPress={() => router.push("/schedule-time")} />
                </InsetGroup>
              ) : null}
            </View>
          )}
          {preset !== "cron" ? <NextRuns times={preview?.times ?? null} error={timingError} /> : null}
        </Group>

        <Group>
          <InsetGroup>
            <ListRow
              title="Computer"
              leading="laptopcomputer"
              value={runsOnLabel}
              valueMenu={runs.length > 1 && !unavailable ? runsOnItems : undefined}
            />
            <ListRow title="Project" leading="folder" value={projectName ?? "Choose a project"} valueMenu={!unavailable ? projectItems : undefined} />
            <ListRow
              title="Agent"
              leading={<ProviderMark kind={draft.provider.kind} size={20} />}
              subtitle={[pillModelName(catalog, draft.model), traits.fast ? "Fast" : null, ...traits.labels, effort ? effortLabel(effort) : null].filter(Boolean).join(" · ")}
              subtitleLines={2}
              value={providerDisplayName(draft.provider.kind) ?? draft.provider.kind}
              chevron
              disabled={unavailable}
              onPress={() => router.push("/schedule-agent")}
            />
          </InsetGroup>
        </Group>

        <SectionHeader title="More options" open={moreOpen || preset === "cron"} onToggle={() => setMoreOpen(!moreOpen)} first />
        {moreOpen || preset === "cron" ? (
          <Group>
            <InsetGroup>
              <ListRow
                title="Each run"
                value={THREAD_CHOICES.find((c) => c.value === draft.thread_policy)?.title}
                valueMenu={unavailable ? undefined : THREAD_CHOICES.map((c) => ({ title: c.title, subtitle: c.detail, checked: c.value === draft.thread_policy, onPress: () => patch({ thread_policy: c.value }) }))}
              />
              <ListRow
                title="If it can’t run"
                value={MISSED_CHOICES.find((c) => c.value === draft.missed)?.title}
                valueMenu={unavailable ? undefined : MISSED_CHOICES.map((c) => ({ title: c.title, subtitle: c.detail, checked: c.value === draft.missed, onPress: () => patch({ missed: c.value }) }))}
              />
              <ListRow
                title="Permissions"
                value={modes.find((m) => m.value === permission)?.label ?? permission}
                valueMenu={locked || unavailable ? undefined : permissionItems}
              />
              {timing.kind !== "every_hours" ? <ListRow title="Time zone" value={draft.time_zone || "The computer’s"} /> : null}
              <ListRow
                title="Use a cron line"
                subtitle="For timings the choices above can’t express."
                trailing={
                  <Toggle
                    accessibilityLabel="Use a cron line"
                    value={preset === "cron"}
                    disabled={unavailable}
                    onValueChange={(on) => choose(on ? "cron" : "weekdays")}
                    trackColor={{ true: colors.accent }}
                  />
                }
              />
            </InsetGroup>
          </Group>
        ) : null}

        {!schedule && parts ? (
          <View style={{ marginBottom: space.lg }}>
            <ScheduleSummary {...parts} tone="on" />
          </View>
        ) : null}
        <ErrorBanner error={error} />
        {!unavailable && (!schedule || dirty) ? (
          <View style={{ gap: space.sm }}>
            <Button role="prominent" busy={saving} disabled={!dirty || !!timingError} onPress={() => void save()}>
              {schedule ? "Save changes" : proposal ? "Approve schedule" : "Create schedule"}
            </Button>
            {schedule ? (
              <Button
                role="plain"
                onPress={() => {
                  setError(null);
                  const saved = editing?.saved;
                  if (saved) setEditing({ draft: saved, preset: presetOf(saved.timing) });
                }}
              >
                Discard changes
              </Button>
            ) : null}
          </View>
        ) : null}

        {schedule ? (
          <View style={{ marginTop: space.xl }}>
            <PastRuns schedule={schedule} />
          </View>
        ) : null}
      </ChromePage>
    </PageChrome>
  );
}
