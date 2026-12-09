// An agent's `kybern_schedule` proposal on the phone: "Approve this schedule?". Nothing exists until the reader answers. The
// name, the prompt and the computer are edited in place, everything else reads as the daemon worded it, and "Open in editor"
// takes the proposal to the schedule page, whose save answers this card with the edited draft (`app/schedule.tsx`). The same
// card, words and answer as the desktop (`packages/kybern-client/src/scheduleTools.ts`).
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { findModel } from "../../../../packages/kybern-client/src/models";
import { encodeDraftParam } from "../../../../packages/kybern-client/src/scheduleDraft.ts";
import {
  sameScheduleMachine,
  scheduleProposalAgent,
  scheduleProposalAnswer,
  scheduleProposalProblem,
  scheduleProposalTiming,
  withScheduleComputer,
} from "../../../../packages/kybern-client/src/scheduleTools.ts";
import type { ApprovalDecision, ApprovalRequest, ScheduleProposalInput } from "../state/protocol";
import { useProviders } from "../state/machineProviders";
import { errorText, machineHub, respondApproval, threadMachine } from "../state/runtime";
import { encodeComputersParam, proposalComputerLabel } from "../state/schedulesModel";
import { ValueMenu, type MenuItem } from "../ui/ActionMenu";
import { Button, ErrorBanner, Field, Icon, T } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { RequestCardShell, RequestHeader } from "./RequestCards";

/** The words the daemon wrote for the parts the card doesn't edit, as a quiet well of rows. */
function Words({ rows }: { rows: { key: string; value: string }[] }) {
  const { colors } = useTheme();
  if (!rows.length) return null;
  return (
    <View style={{ borderRadius: radius.md, backgroundColor: colors.raised, paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.sm }}>
      {rows.map((row) => (
        <View key={row.key} style={{ flexDirection: "row", gap: space.md }}>
          <T variant="footnote" tone="muted" style={{ width: 96 }}>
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
  const [error, setError] = useState("");
  const computers = input.computers ?? [];
  const chosen = computers.findIndex((choice) => sameScheduleMachine(choice.machine, draft.machine));
  const picks = computers.length > 1;
  const computerText = proposalComputerLabel(chosen >= 0 ? computers[chosen]!.label : input.words.computer);
  const edited = draft.prompt !== input.draft.prompt;
  const problem = scheduleProposalProblem(draft);
  // A daemon that names the model already did; for an older one, the model's name from the catalog of the computer that asked.
  const askerId = threadMachine(approval.thread_id) ?? machineHub().homeMachineId;
  const providers = useProviders(askerId ? { machineId: askerId, reachable: true } : undefined);
  const modelName = input.words.model_name ? null : findModel(providers.find((p) => p.kind === draft.provider.kind)?.models ?? [], draft.model)?.display_name;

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
    ...(picks ? [] : [{ key: "Computer", value: computerText }]),
    { key: "When", value: scheduleProposalTiming(input, draft) },
    { key: "Project", value: input.words.project },
    { key: "Agent", value: scheduleProposalAgent(input, modelName) },
    { key: "Permissions", value: input.words.permissions },
    { key: "Each run", value: input.words.each_run },
    { key: "If it can’t run", value: input.words.if_missed },
  ].filter((row) => row.value);

  return (
    <RequestCardShell label="Approve this schedule?">
      <RequestHeader icon="clock" title="Approve this schedule?" meta="Nothing runs until you approve it." />
      <Field
        label="Schedule name"
        value={draft.name}
        placeholder={input.words.name}
        editable={!busy}
        returnKeyType="done"
        onChangeText={(name) => {
          setError("");
          setDraft((d) => ({ ...d, name: name.replace(/\n/g, "") }));
        }}
      />
      <Field
        label="What the agent does each time"
        value={draft.prompt}
        editable={!busy}
        multiline
        style={{ minHeight: 88, maxHeight: 220, textAlignVertical: "top" }}
        onChangeText={(prompt) => {
          setError("");
          setDraft((d) => ({ ...d, prompt }));
        }}
      />
      {picks ? (
        <ValueMenu
          items={computerItems}
          title="Computer"
          label={`Computer: ${computerText}`}
          disabled={busy}
          style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: colors.raised }}
          valueStyle={{ maxWidth: "65%" }}
        >
          {(value) => (
            <>
              <T variant="label" style={{ flex: 1 }}>
                Computer
              </T>
              {value(
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1 }}>
                  <T variant="label" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {computerText}
                  </T>
                  <Icon name="chevron.up.chevron.down" size={13} color={colors.muted} />
                </View>,
              )}
            </>
          )}
        </ValueMenu>
      ) : null}
      <Words rows={rows} />
      <ErrorBanner error={error || (edited && problem ? problem : "")} />
      <View style={{ flexDirection: "row", gap: 10 }}>
        <View style={{ flex: 1 }}>
          <Button disabled={busy} onPress={() => void respond({ decision: "deny" })}>
            Decline
          </Button>
        </View>
        <View style={{ flex: 1 }}>
          <Button
            role="prominent"
            busy={busy}
            disabled={!!problem}
            onPress={() => void respond(scheduleProposalAnswer({ ...draft, name: draft.name.trim() }))}
          >
            Approve
          </Button>
        </View>
      </View>
      <Button
        role="plain"
        disabled={busy}
        onPress={() =>
          router.push({
            pathname: "/schedule",
            params: { draft: encodeDraftParam(draft), proposal: approval.id, thread: approval.thread_id, computers: encodeComputersParam(computers) },
          })
        }
      >
        Open in editor
      </Button>
    </RequestCardShell>
  );
}
