import { router, Stack } from "expo-router";
import { useMemo } from "react";
import { Platform, View } from "react-native";
import { MODEL_SHEET_DETENT, ModelSheet } from "../src/features/ModelSheet";
import { useLayout } from "../src/state/layout";
import { useProviders } from "../src/state/machineProviders";
import { patchDraft, useEditing } from "../src/state/scheduleEdit";
import { agentMachine } from "../src/state/schedulesModel";
import { machineHub, useMachineView } from "../src/state/runtime";
import { Tap } from "../src/ui/primitives";

const LIVE = new Set(["online", "relaying", "needs-update"]);

/** The agent a schedule runs: the model sheet of the machine that runs it, which changes the draft the editor shows. */
export default function ScheduleAgentScreen() {
  const editing = useEditing();
  const view = useMachineView();
  const { regular } = useLayout();
  const machineId = editing ? agentMachine(editing.draft.machine, editing.holder, machineHub().homeMachineId) : undefined;
  const live = view.machines.some((m) => m.machineId === machineId && LIVE.has(m.status));
  const source = useMemo(() => (machineId ? { machineId, reachable: live } : undefined), [machineId, live]);
  const providers = useProviders(source);
  // ACP agents are accounts of one machine, which a schedule's agent (the `default` instance) can't name.
  const available = useMemo(() => providers.filter((p) => p.available && p.kind !== "acp"), [providers]);
  const draft = editing?.draft;
  return (
    <>
      <Stack.Screen
        options={{
          title: "",
          sheetAllowedDetents: regular ? [1] : [MODEL_SHEET_DETENT, 1],
          ...(Platform.OS === "ios" ? { headerShown: false } : null),
        }}
      />
      <View
        style={{ flex: 1, paddingTop: Platform.OS === "ios" ? 8 : 0 }}
        accessibilityActions={[{ name: "escape" }]}
        onAccessibilityEscape={() => router.back()}
      >
        {/* For VoiceOver and TalkBack: an explicit way out of a sheet without a header. */}
        <View style={{ position: "absolute", top: 0, end: 0, zIndex: 1, opacity: 0.02 }}>
          <Tap label="Done" hint="Closes the agent sheet" feedback="none" onPress={() => router.back()}>
            <View />
          </Tap>
        </View>
        <ModelSheet
          providers={available}
          machine={source}
          current={draft ? { ...draft.provider, model: draft.model, effort: draft.effort } : null}
          onChoose={(target, model) => {
            patchDraft({ provider: { kind: target.kind, instance: target.instance }, model: model.id || null, effort: model.custom ? null : (model.default_effort ?? null) });
            router.back();
          }}
          onCustom={(target, id) => {
            patchDraft({ provider: { kind: target.kind, instance: target.instance }, model: id, effort: null });
            router.back();
          }}
          onEffort={(effort) => patchDraft({ effort: effort || null })}
          onVariant={(model) => patchDraft({ model })}
        />
      </View>
    </>
  );
}
