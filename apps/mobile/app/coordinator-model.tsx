import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { COORDINATOR_ROLES, COORDINATOR_SETTINGS_COPY, cleanRoleDefault, withRoleOverride } from "../../../packages/kybern-client/src/coordinatorSettings";
import { findModel } from "../../../packages/kybern-client/src/models";
import { saveProjectCoordinator } from "../src/features/ProjectCoordinator";
import type { CoordinatorRole, ProviderKind, RoleDefault } from "../src/state/protocol";
import { errorText, useApp } from "../src/state/runtime";
import { ErrorBanner, Group, Page, T } from "../src/ui/primitives";
import { EffortControl, ModelPicker, OptionRow, OptionTile } from "../src/features/ModelPicker";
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
  const [kind, setKind] = useState<ProviderKind | undefined>(current?.provider?.kind ?? available[0]?.kind);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const provider = app.providers.find((item) => item.kind === kind);
  const sameAgent = current?.provider?.kind === kind;
  const selected = sameAgent && current?.model ? findModel(provider?.models ?? [], current.model)?.id ?? current.model : null;
  const efforts = (sameAgent && current?.model ? findModel(provider?.models ?? [], current.model)?.efforts : null) ?? [];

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
  const instance = (k: ProviderKind) => (app.providers.find((item) => item.kind === k)?.instances.includes("default") ? "default" : app.providers.find((item) => item.kind === k)?.instances[0] ?? "default");

  return (
    <>
      <Stack.Screen
        options={{
          title: known ? `${known.label} model` : "Model",
          headerRight: () => <DonePill label="Close" onPress={() => router.back()} />,
        }}
      />
      <Page>
        <ErrorBanner error={error} />
        {!project || !known ? (
          <T tone="secondary">This project or kind of work is no longer available. Close this and open the Project sheet again.</T>
        ) : (
          <>
            <View style={{ marginBottom: 20 }}>
              <OptionRow
                title={COORDINATOR_SETTINGS_COPY.useDefault}
                detail="Follow the computer's Coordinator defaults for this kind of work."
                detailLines={2}
                leading={<OptionTile icon="sparkle" />}
                checked={!current}
                disabled={busy}
                onPress={() => void save(null)}
              />
            </View>
            <Group title="Agent">
              {available.map((item) => (
                <OptionRow
                  key={item.kind}
                  title={item.display_name}
                  label={`Use ${item.display_name}`}
                  leading={<OptionTile kind={item.kind} />}
                  checked={kind === item.kind}
                  disabled={busy}
                  onPress={() => setKind(item.kind)}
                />
              ))}
            </Group>
            {sameAgent && efforts.length > 0 && (
              <Group title="Reasoning effort">
                <EffortControl
                  efforts={efforts}
                  value={current?.effort ?? ""}
                  disabled={busy}
                  onChange={(effort) => void save({ ...current, effort: effort || null }, false)}
                />
              </Group>
            )}
            <Group title="Model">
              <ModelPicker
                kind={kind}
                catalog={provider?.models ?? []}
                selected={selected}
                includeDefault={false}
                disabled={busy || !kind}
                onChoose={(model) => kind && void save({ provider: { kind, instance: instance(kind) }, model: model.id, effort: model.default_effort ?? null })}
                onCustom={(id) => {
                  if (kind) void save({ provider: { kind, instance: instance(kind) }, model: id });
                }}
              />
            </Group>
          </>
        )}
      </Page>
    </>
  );
}
