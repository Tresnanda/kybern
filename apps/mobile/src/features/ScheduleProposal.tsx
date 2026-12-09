// An agent's `kybern_schedule` proposal on the phone. Nothing exists until the reader answers. The card reads like the schedule
// it would make: a clock tile, the name and when it runs, the prompt as a quote, the computer and the model as chips, and the
// rest behind More. The computer chip picks another computer; Edit takes the proposal to the schedule page, whose save answers
// this card with the edited draft (`app/schedule.tsx`). The same answer as the desktop (`packages/kybern-client/src/scheduleTools.ts`).
//
//   [⏰] Morning CI check
//        Weekdays at 9:00 AM
//   ┌ Check last night's CI runs and open an issue for each new failure. ┐
//   (💻 fedora ⌄) (✳ Haiku 5.5) (More ⌄)
//   Decline                                   (Edit) (Approve)
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { findModel } from "../../../../packages/kybern-client/src/models";
import { encodeDraftParam } from "../../../../packages/kybern-client/src/scheduleDraft.ts";
import { deviceZone, plainTiming, timingShort, zoneLabel } from "../../../../packages/kybern-client/src/scheduleFormat.ts";
import {
  sameScheduleMachine,
  scheduleProposalAnswer,
  scheduleProposalProblem,
  withScheduleComputer,
} from "../../../../packages/kybern-client/src/scheduleTools.ts";
import type { ApprovalDecision, ApprovalRequest, ScheduleProposalInput } from "../state/protocol";
import { useProviders } from "../state/machineProviders";
import { errorText, machineHub, respondApproval, threadMachine } from "../state/runtime";
import { encodeComputersParam, proposalComputerLabel } from "../state/schedulesModel";
import { MenuButton, type MenuItem } from "../ui/ActionMenu";
import { Chip, ChipFace, CHIP_SLOP } from "../ui/Chip";
import { ProviderMark } from "../ui/ProviderMark";
import { Button, ErrorBanner, Icon, T } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { pillModelName } from "./modelPickerModel";
import { RequestCardShell } from "./RequestCards";

const TILE = 34;

/** Label and value rows behind More: Project, Permissions, Each run, If it can't run, the time zone. */
function Facts({ rows }: { rows: { key: string; value: string }[] }) {
  return (
    <View style={{ gap: space.sm }}>
      {rows.map((row) => (
        <View key={row.key} style={{ flexDirection: "row", gap: space.md }}>
          <T variant="footnote" tone="muted" style={{ width: 104 }}>
            {row.key}
          </T>
          <T variant="footnote" style={{ flex: 1 }} selectable>
            {row.value}
          </T>
        </View>
      ))}
    </View>
  );
}

export function ScheduleProposalCard({ approval, input }: { approval: ApprovalRequest; input: ScheduleProposalInput }) {
  const { colors } = useTheme();
  const [draft, setDraft] = useState(input.draft);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const computers = input.computers ?? [];
  const chosen = computers.findIndex((choice) => sameScheduleMachine(choice.machine, draft.machine));
  const picks = computers.length > 1;
  const computerText = proposalComputerLabel(chosen >= 0 ? computers[chosen]!.label : input.words.computer);
  const problem = scheduleProposalProblem(draft);
  // A daemon that names the model already did; for an older one, the model's name from the catalog of the computer that asked.
  const askerId = threadMachine(approval.thread_id) ?? machineHub().homeMachineId;
  const providers = useProviders(askerId ? { machineId: askerId, reachable: true } : undefined);
  const catalog = providers.find((p) => p.kind === draft.provider.kind)?.models ?? [];
  const named = input.words.model_name || findModel(catalog, draft.model)?.display_name || null;
  const model = named ? pillModelName([], named) : pillModelName(catalog, draft.model);
  const name = draft.name.trim() || input.words.name;
  const zone = draft.time_zone && draft.time_zone !== deviceZone() ? zoneLabel(draft.time_zone) : "";

  async function respond(decision: ApprovalDecision) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await respondApproval(approval, decision);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e) {
      setError(errorText(e, "send your answer"));
    } finally {
      setBusy(false);
    }
  }

  const computerItems: MenuItem[] = computers.map((choice, index) => ({
    title: proposalComputerLabel(choice.label),
    subtitle: choice.offline ? "Offline now" : undefined,
    icon: choice.machine.kind === "any" ? "globe" : "laptopcomputer",
    checked: index === chosen,
    onPress: () => {
      setError("");
      setDraft((d) => withScheduleComputer(d, choice));
    },
  }));

  const rows = [
    { key: "Project", value: input.words.project },
    { key: "Permissions", value: input.words.permissions },
    { key: "Each run", value: input.words.each_run },
    { key: "If it can’t run", value: input.words.if_missed },
    { key: "Time zone", value: zone },
  ].filter((row) => row.value);

  return (
    <RequestCardShell label={`Approve the schedule ${name}?`}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <View style={{ width: TILE, height: TILE, borderRadius: radius.sm, backgroundColor: colors.accentSoft, alignItems: "center", justifyContent: "center" }}>
          <Icon name="clock" size={19} color={colors.accent} />
        </View>
        <View style={{ flex: 1, gap: 1 }}>
          <T variant="rowTitle" numberOfLines={2} style={{ fontWeight: "600" }}>
            {name}
          </T>
          <T variant="subhead" tone="secondary">
            {timingShort(plainTiming(draft.timing))}
          </T>
        </View>
      </View>

      <View style={{ gap: space.md }}>
        <View style={{ borderRadius: radius.md - 2, backgroundColor: colors.raised, paddingHorizontal: space.md, paddingVertical: 9 }}>
          <T variant="subhead" selectable numberOfLines={8}>
            {draft.prompt}
          </T>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {picks ? (
            <MenuButton items={computerItems} title="Computer" label={`Computer: ${computerText}. Change computer`} radius={radius.full} hitSlop={CHIP_SLOP} disabled={busy} style={{ flexShrink: 1 }}>
              <ChipFace icon="laptopcomputer" label={computerText} trailing="chevron.down" />
            </MenuButton>
          ) : (
            <Chip icon="laptopcomputer" label={computerText} spoken={`Computer: ${computerText}`} />
          )}
          <Chip leading={<ProviderMark kind={draft.provider.kind} size={14} />} label={model} spoken={`Model: ${model}`} />
          {rows.length ? (
            <Chip outlined label={more ? "Less" : "More"} trailing={more ? "chevron.up" : "chevron.down"} spoken={more ? "Show less" : "Show more details"} onPress={() => setMore(!more)} />
          ) : null}
        </View>

        {more ? <Facts rows={rows} /> : null}
      </View>

      {error || problem ? <ErrorBanner error={error || problem || ""} /> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Button role="plain" size="medium" disabled={busy} onPress={() => void respond({ decision: "deny" })}>
          Decline
        </Button>
        <View style={{ flex: 1 }} />
        <Button
          role="tinted"
          size="medium"
          disabled={busy}
          label="Edit in the schedule editor"
          onPress={() =>
            router.push({
              pathname: "/schedule",
              params: { draft: encodeDraftParam(draft), proposal: approval.id, thread: approval.thread_id, computers: encodeComputersParam(computers) },
            })
          }
        >
          Edit
        </Button>
        <Button role="prominent" size="medium" busy={busy} disabled={!!problem} onPress={() => void respond(scheduleProposalAnswer({ ...draft, name: draft.name.trim() }))}>
          Approve
        </Button>
      </View>
    </RequestCardShell>
  );
}
