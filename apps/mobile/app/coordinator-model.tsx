import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Platform, View } from "react-native";
import { COORDINATOR_ROLES, COORDINATOR_SETTINGS_COPY, cleanRoleDefault, withRoleOverride } from "../../../packages/kybern-client/src/coordinatorSettings";
import { saveProjectCoordinator } from "../src/features/ProjectCoordinator";
import type { CoordinatorRole, RoleDefault } from "../src/state/protocol";
import { errorText, useApp } from "../src/state/runtime";
import { ErrorBanner, Page, T, Tap } from "../src/ui/primitives";
import { OptionRow, OptionTile } from "../src/features/ModelPicker";
import { MODEL_SHEET_DETENT, ModelSheet } from "../src/features/ModelSheet";
import { useLayout } from "../src/state/layout";
import { useLists } from "../src/state/useLists";
import { DonePill } from "../src/ui/glass";

/** The model a project's Coordinator delegates one kind of work to: an agent, a model, an effort, or the default. */
export default function CoordinatorModelScreen() {
  const { projectId, role } = useLocalSearchParams<{ projectId?: string; role?: string }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const project = lists.projects.find((item) => item.id === projectId);
  const known = COORDINATOR_ROLES.find((item) => item.role === role);
  const current = known ? cleanRoleDefault(project?.coordinator?.role_defaults?.[known.role]) : null;
  const available = app.providers.filter((provider) => provider.available);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { regular } = useLayout();

  const save = async (value: RoleDefault | null, close = true) => {
    if (!projectId || !known || busy) return;
    setBusy(true);
    setError("");
    try {
      await saveProjectCoordinator(projectId, withRoleOverride(project?.coordinator ?? null, known.role as CoordinatorRole, value));
      if (close) router.back();
    } catch (e) {
      setError(errorText(e, "save the coordinator settings"));
    } finally {
      setBusy(false);
    }
  };

  if (!project || !known)
    return (
      <>
        <Stack.Screen options={{ title: "Model", headerRight: () => <DonePill label="Close" onPress={() => router.back()} /> }} />
        <Page>
          <T tone="secondary">This project or kind of work is no longer available. Close this and open the Project sheet again.</T>
        </Page>
      </>
    );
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
          <Tap label="Done" hint="Closes the model sheet" feedback="none" onPress={() => router.back()}>
            <View />
          </Tap>
        </View>
        <ModelSheet
          providers={available}
          current={current?.provider ? { ...current.provider, model: current.model, effort: current.effort } : null}
          includeDefault={false}
          busy={busy}
          head={
            <View style={{ marginBottom: 8 }}>
              <OptionRow
                title={COORDINATOR_SETTINGS_COPY.useDefault}
                detail={`Follow the computer's Coordinator defaults for ${known.label.toLowerCase()}.`}
                detailLines={2}
                leading={<OptionTile icon="brain.head.profile" />}
                checked={!current}
                disabled={busy}
                onPress={() => void save(null)}
              />
            </View>
          }
          notice={error ? <ErrorBanner error={error} /> : null}
          onChoose={(target, model) => void save({ provider: target, model: model.id || null, effort: model.default_effort ?? null })}
          onCustom={(target, id) => save({ provider: target, model: id })}
          onEffort={(effort) => current && void save({ ...current, effort: effort || null }, false)}
          onVariant={(model) => current && void save({ ...current, model }, false)}
        />
      </View>
    </>
  );
}
