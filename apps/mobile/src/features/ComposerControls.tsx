import { useState, type ReactNode } from "react";
import { Keyboard, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { router } from "expo-router";
import { setDraft, useDraft } from "../state/draft";
import { useComposerProviders } from "../state/machineProviders";
import { accountLabel } from "../state/accountLabel";
import { limitPace } from "../../../../packages/kybern-client/src/limitPace";
import { onlyFullAccess, permissionLockNote } from "../../../../packages/kybern-client/src/permissionModes";
import { Toggle } from "../ui/Toggle";
import { showToast } from "../ui/Toast";
import type { CoordinatorSwitchHarnessParams, PermissionMode, ProviderStatus, Thread } from "../state/protocol";
import { coordinatorEditsEnforced } from "../../../../packages/kybern-client/src/coordinator";
import { providerDisplayName } from "../state/protocol";
import {
  errorText,
  loadThread,
  refresh,
  rpc,
  useThreadValue,
} from "../state/runtime";
import {
  Icon,
  T,
  Tap,
  styles,
  ErrorBanner,
  Page,
  Group,
  Field,
} from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { GlassPill, useGlass } from "../ui/glass";
import { useLayout } from "../state/layout";
import { useTheme } from "../ui/theme";
import type { ThreadState } from "../state/transcript";
import {
  backendLabel,
  catalogBackends,
  changeTrait,
  findModel,
  modelChoices,
  parameterSwitch,
  selectedVariant,
  traitUnavailableReason,
  traitValues,
  triggerTraits,
} from "../../../../packages/kybern-client/src/models";
const selectUsage = (state: ThreadState) => state.providerUsage;

const modes: { value: PermissionMode; label: string; detail: string }[] = [
  {
    value: "supervised",
    label: "Ask before acting",
    detail: "Review commands and edits before they run.",
  },
  {
    value: "accept-edits",
    label: "Allow edits",
    detail: "Allow file edits; ask before running commands.",
  },
  {
    value: "auto",
    label: "Automatic",
    detail: "Let the agent decide when to ask.",
  },
  {
    value: "full-access",
    label: "Full access",
    detail: "Allow commands and edits without asking.",
  },
];
function permissionChoices(kind: string, sessionId?: string | null) {
  if (kind !== "cursor" || (sessionId && !sessionId.startsWith("cursor-sdk:"))) return modes;
  return modes.filter((m) => m.value === "auto" || m.value === "full-access").map((m) => m.value === "auto"
    ? { ...m, label: "Auto-review", detail: "Run in Cursor’s sandbox with automatic review; no approval prompts." }
    : { ...m, detail: "Disable Cursor’s sandbox and automatic review." });
}
export function ComposerControls({
  thread,
  disabled,
  leading,
  trailing,
}: {
  thread?: Thread | null;
  disabled?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const draft = useDraft();
  const usage = useThreadValue(thread?.id ?? "", selectUsage);
  const { colors } = useTheme();
  const glass = useGlass();
  const kind = thread?.provider.kind ?? draft.provider;
  const providers = useComposerProviders(thread);
  const provider = providers.find((p) => p.kind === kind);
  const model = thread ? thread.model : draft.model;
  const effort = thread ? thread.effort : draft.effort;
  // Antigravity on `-p` only runs in Full access, whatever the draft or the last agent had.
  const locked = onlyFullAccess(provider ?? kind);
  const mode = locked ? "full-access" : (thread?.permission_mode ?? draft.permission);
  const selectedModel = findModel(provider?.models ?? [], model);
  const modelLabel =
    selectedModel?.display_name || model || providerDisplayName(kind);
  const context = usage?.context;
  const fraction =
    context && context.window_tokens > 0
      ? Math.max(0, Math.min(1, context.used_tokens / context.window_tokens))
      : 0;
  const effortLabel = effort
    ? effort.charAt(0).toUpperCase() + effort.slice(1)
    : "";
  const traits = triggerTraits(selectedModel, model);
  const traitLabel = [traits.fast ? "Fast" : null, ...traits.labels].filter(Boolean).join(" · ");
  // The provider's mark sits beside the name, so the pill drops the brand word
  // ("Claude Haiku 5.5" → "Haiku 5.5", "GPT-5.5" → "5.5") and the name and
  // effort fit while a turn runs and Stop takes room.
  const compactModel = modelLabel.replace(/^(?:claude|gpt|gemini)(?:[- ](?=\S)|(?=\d))/i, "") || modelLabel;
  const permissionLabel =
    permissionChoices(kind, thread?.provider_session_id).find((item) => item.value === mode)?.label ?? mode;
  function openOptions(section: "model" | "permissions" | "usage") {
    router.push({
      pathname: "/composer-options",
      params: { section, ...(thread ? { threadId: thread.id } : {}) },
    });
  }
  // The card's bottom row, as in the reference: "+", the model as a small pill,
  // then the quieter controls and Send at the trailing edge.
  return (
    <View style={[styles.line, { gap: 0 }]}>
      {leading}
      <View style={{ width: 4 }} />
      <GlassPill
        variant="well"
        height={32}
        label={`${modelLabel}${effort ? `, ${effort} effort` : ""}${traitLabel ? `, ${traitLabel}` : ""}. Change model and reasoning`}
        disabled={disabled}
        onPress={() => openOptions("model")}
        style={{ paddingHorizontal: 11, gap: 6, flexShrink: 1 }}
      >
        <ProviderMark kind={kind} size={15} />
        <T variant="caption" numberOfLines={1} style={{ flexShrink: 1 }}>
          {compactModel}
          {effortLabel || traitLabel ? (
            <T variant="caption" tone="secondary">
              {" "}
              {[effortLabel, traitLabel].filter(Boolean).join(" · ")}
            </T>
          ) : null}
        </T>
      </GlassPill>
      <View style={{ flex: 1, minWidth: 4 }} />
      <Tap
        label={`Permissions: ${permissionLabel}`}
        disabled={disabled}
        onPress={() => openOptions("permissions")}
        style={{ width: 40, alignItems: "center" }}
      >
        <Icon
          name="lock.shield"
          size={18}
          color={mode === "full-access" ? colors.warning : colors.secondary}
        />
      </Tap>
      {thread && (
        <Tap
          label={
            context
              ? `Context usage: ${Math.round(fraction * 100)} percent`
              : "Context usage unavailable"
          }
          disabled={disabled}
          onPress={() => openOptions("usage")}
          style={{ width: 40, alignItems: "center" }}
        >
          <Svg width={20} height={20} viewBox="0 0 20 20">
            <Circle
              cx={10}
              cy={10}
              r={7.5}
              stroke={glass.tokens.track}
              strokeWidth={2.5}
              fill="none"
            />
            {fraction > 0 && (
              <Circle
                cx={10}
                cy={10}
                r={7.5}
                stroke={fraction >= 0.85 ? colors.warning : colors.ink}
                strokeWidth={2.5}
                fill="none"
                strokeLinecap="round"
                strokeDasharray={`${fraction * 47.124} 47.124`}
                rotation={-90}
                origin="10, 10"
              />
            )}
          </Svg>
        </Tap>
      )}
      {trailing}
    </View>
  );
}

export function ComposerOptions({
  thread,
  section: open,
}: {
  thread?: Thread | null;
  section: "permissions" | "model" | "usage";
}) {
  const draft = useDraft();
  const usage = useThreadValue(thread?.id ?? "", selectUsage);
  const { colors } = useTheme();
  const kind = thread?.provider.kind ?? draft.provider;
  const instance = thread?.provider.instance ?? draft.instance ?? "default";
  const ran = !!thread?.provider_session_id;
  const providers = useComposerProviders(thread);
  const provider = providers.find((p) => p.kind === kind);
  const model = thread ? thread.model : draft.model;
  const effort = thread ? thread.effort : draft.effort;
  // Antigravity on `-p` only runs in Full access, whatever the draft or the last agent had.
  const locked = onlyFullAccess(provider ?? kind);
  const mode = locked ? "full-access" : (thread?.permission_mode ?? draft.permission);
  const selectedModel = findModel(provider?.models ?? [], model);
  const context = usage?.context;
  const fraction =
    context && context.window_tokens > 0
      ? Math.min(1, context.used_tokens / context.window_tokens)
      : 0;
  const [busy, setBusy] = useState(false);
  // Which inline list is open: the agent, the account, the effort, or one model trait (`trait:<id>`).
  const [choosing, setChoosing] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const coordinator = !!thread?.coordinator_project_id;
  const idle = !thread || thread.status === "idle" || thread.status === "failed";
  // A provider subagent's harness and model belong to its parent.
  const canSwitchAgent = !thread?.subagent && idle;
  const { models: visibleModels, customId } = modelChoices(
    provider?.models ?? [],
    model,
    modelQuery,
  );
  // One harness can route the same model name through several backends.
  const multiBackend = catalogBackends(provider?.models ?? []).length > 1;
  const variant = selectedVariant(selectedModel, model);
  const efforts = [
    "",
    ...((variant?.efforts?.length ? variant.efforts : selectedModel?.efforts) ??
      provider?.supported_efforts ??
      []),
  ];
  const traits = selectedModel?.parameters ?? [];
  const values = traitValues(selectedModel, model);
  const accounts = provider?.instances ?? [];
  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } catch (cause) {
      setError(errorText(cause, "change that setting"));
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function switchCoordinator(request: Omit<CoordinatorSwitchHarnessParams, "project_id">) {
    if (!thread?.coordinator_project_id || !idle) throw new Error("Finish or stop the current turn before changing the Coordinator’s harness.");
    await rpc("coordinator.switch_harness", { project_id: thread.coordinator_project_id, ...request });
    await Promise.all([refresh(), loadThread(thread.id)]);
  }
  /** Agent or account for this thread or the next new chat. */
  async function chooseTarget(next: ProviderStatus, nextInstance?: string) {
    if (busy || !canSwitchAgent) return;
    const inst = nextInstance ?? (next.instances.includes("default") ? "default" : next.instances[0] ?? "default");
    setChoosing(null);
    if (next.kind === kind && inst === instance) return;
    const permission = next.supported_permission_modes.includes(mode)
      ? mode : next.supported_permission_modes[0] ?? "supervised";
    if (!thread) {
      setDraft({ provider: next.kind, instance: inst, ...(next.kind !== kind ? { model: "", effort: "" } : {}), ...(onlyFullAccess(next) ? {} : { permission }) });
      setModelQuery("");
      return;
    }
    await act(async () => {
      if (coordinator) await switchCoordinator({ provider: { kind: next.kind, instance: inst }, permission_mode: permission });
      else {
        await rpc("threads.target.set", {
          thread_id: thread.id,
          target: { provider: { kind: next.kind, instance: inst }, ...(next.kind === kind ? { model, effort } : {}) },
          inherit_account: false,
        });
        await Promise.all([refresh(), loadThread(thread.id)]);
      }
      showToast(next.kind === kind ? (ran && inst === "default" ? "Using the CLI account" : `Using the ${accountLabel(inst)} account`) : `Switched to ${next.display_name}`);
    });
    setModelQuery("");
  }

  async function update(patch: {
    model?: string;
    effort?: string;
    permission_mode?: PermissionMode;
  }) {
    if (!thread) {
      setDraft({
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.permission_mode ? { permission: patch.permission_mode } : {}),
      });
      return true;
    }
    return act(async () => {
      if (thread.coordinator_project_id && (patch.model !== undefined || patch.effort !== undefined)) {
        const nextModel = patch.model !== undefined ? patch.model || undefined : thread.model || undefined;
        const nextEffort = patch.effort !== undefined ? patch.effort || undefined : patch.model !== undefined ? undefined : thread.effort || undefined;
        await switchCoordinator({
          provider: thread.provider,
          ...(nextModel ? { model: nextModel } : {}),
          ...(nextEffort ? { effort: nextEffort } : {}),
          permission_mode: thread.permission_mode,
        });
      } else {
        await rpc("threads.update", { thread_id: thread.id, ...patch });
        await Promise.all([refresh(), loadThread(thread.id)]);
      }
    });
  }
  const chooseTrait = (parameterId: string, next: string) => {
    const changed = selectedModel ? changeTrait(selectedModel, model, parameterId, next) : undefined;
    if (changed) void update({ model: changed.id }).then((saved) => saved && setChoosing(null));
  };
  return (
    <Page>
      <ErrorBanner error={error} />
      {open === "permissions" &&
        permissionChoices(kind, thread?.provider_session_id)
          .filter((m) => (kind === "cursor" && !!thread?.provider_session_id && !thread.provider_session_id.startsWith("cursor-sdk:")) || provider?.supported_permission_modes.includes(m.value))
          .map((m) => (
            <Tap
              key={m.value}
              label={m.label}
              selected={mode === m.value}
              disabled={busy || locked}
              onPress={() => {
                void update({ permission_mode: m.value }).then((saved) => {
                  if (saved) router.back();
                });
              }}
              style={[
                styles.spread,
                {
                  padding: 16,
                  marginBottom: 8,
                  borderRadius: 20,
                  backgroundColor:
                    mode === m.value ? colors.accentSoft : colors.raised,
                },
              ]}
            >
              <View style={{ flex: 1, gap: 5 }}>
                <T variant="label">{m.label}</T>
                <T variant="caption" tone="secondary">
                  {m.detail}
                </T>
              </View>
              {mode === m.value && <Icon name="checkmark" size={14} />}
            </Tap>
          ))}
      {open === "permissions" && (
        <T variant="caption" tone="secondary" style={{ marginTop: 4 }}>
          {permissionLockNote(provider ?? kind) ??
            (thread ? "Applies from the agent's next action in this thread." : "Applies to the next chat you start.")}
        </T>
      )}
      {open === "model" && (
        <>
          <View
            style={{
              borderRadius: 18,
              backgroundColor: colors.surface,
              paddingHorizontal: 16,
              marginBottom: 20,
            }}
          >
            <Tap
              label={`Agent: ${provider?.display_name ?? providerDisplayName(kind)}. Choose agent`}
              disabled={busy || !canSwitchAgent}
              onPress={() => setChoosing(choosing === "agent" ? null : "agent")}
              style={[styles.line, { minHeight: 54 }]}
            >
              <ProviderMark kind={kind} size={22} />
              <T style={{ flex: 1 }}>{provider?.display_name ?? providerDisplayName(kind)}</T>
              {canSwitchAgent && <Icon name="chevron.down" size={12} />}
            </Tap>
            {accounts.length > 1 && (
              <>
                <View style={{ height: 1, backgroundColor: colors.line }} />
                <Tap
                  label={`Account: ${accountLabel(instance, ran)}. Choose account`}
                  disabled={busy || !canSwitchAgent}
                  onPress={() => setChoosing(choosing === "account" ? null : "account")}
                  style={[styles.spread, { minHeight: 50 }]}
                >
                  <T variant="caption" tone="secondary">
                    Account
                  </T>
                  <View style={styles.line}>
                    <T variant="caption">{accountLabel(instance, ran)}</T>
                    {canSwitchAgent && <Icon name="chevron.down" size={12} />}
                  </View>
                </Tap>
              </>
            )}
            {efforts.length > 1 && <View style={{ height: 1, backgroundColor: colors.line }} />}
            {efforts.length > 1 && <Tap
              label={`Reasoning effort: ${effort || "Default"}`}
              onPress={() =>
                setChoosing(choosing === "effort" ? null : "effort")
              }
              style={[styles.spread, { minHeight: 50 }]}
            >
              <T variant="caption" tone="secondary">
                Reasoning effort
              </T>
              <View style={styles.line}>
                <T variant="caption" style={{ textTransform: "capitalize" }}>
                  {effort || "Default"}
                </T>
                <Icon name="chevron.down" size={12} />
              </View>
            </Tap>}
            {traits.map((parameter) => {
              const toggle = parameterSwitch(parameter);
              const value = values[parameter.id] ?? parameter.default;
              if (toggle) {
                const reason = traitUnavailableReason(selectedModel!, model, parameter.id, value === toggle.on ? toggle.off : toggle.on);
                return (
                  <View key={parameter.id}>
                    <View style={{ height: 1, backgroundColor: colors.line }} />
                    <View style={[styles.spread, { minHeight: 50, paddingVertical: 8 }]}>
                      <View style={{ flex: 1, gap: 2 }}>
                        <T variant="caption" tone="secondary">
                          {parameter.label}
                        </T>
                        {reason ? (
                          <T variant="caption" tone="muted">
                            {reason}
                          </T>
                        ) : null}
                      </View>
                      <Toggle
                        value={value === toggle.on}
                        disabled={busy || !!reason}
                        accessibilityLabel={parameter.label}
                        onValueChange={(on) => chooseTrait(parameter.id, on ? toggle.on : toggle.off)}
                      />
                    </View>
                  </View>
                );
              }
              return (
                <View key={parameter.id}>
                  <View style={{ height: 1, backgroundColor: colors.line }} />
                  <Tap
                    label={`${parameter.label}: ${parameter.values.find((item) => item.value === value)?.label ?? value}`}
                    disabled={busy}
                    onPress={() => setChoosing(choosing === `trait:${parameter.id}` ? null : `trait:${parameter.id}`)}
                    style={[styles.spread, { minHeight: 50 }]}
                  >
                    <T variant="caption" tone="secondary">
                      {parameter.label}
                    </T>
                    <View style={styles.line}>
                      <T variant="caption">{parameter.values.find((item) => item.value === value)?.label ?? value}</T>
                      <Icon name="chevron.down" size={12} />
                    </View>
                  </Tap>
                </View>
              );
            })}
          </View>
          {choosing === "account" && provider && (
            <Group title="Choose an account">
              <View style={{ borderRadius: 18, backgroundColor: colors.surface }}>
                {accounts.map((item) => (
                  <Tap
                    key={item}
                    label={`Use ${accountLabel(item, ran)}`}
                    selected={item === instance}
                    disabled={busy}
                    onPress={() => void chooseTarget(provider, item)}
                    style={[styles.spread, { paddingHorizontal: 16, minHeight: 50 }]}
                  >
                    <T>{accountLabel(item, ran)}</T>
                    {item === instance && <Icon name="checkmark" size={16} />}
                  </Tap>
                ))}
              </View>
            </Group>
          )}
          {traits.map((parameter) => {
            if (choosing !== `trait:${parameter.id}` || parameterSwitch(parameter)) return null;
            const value = values[parameter.id] ?? parameter.default;
            return (
              <Group key={parameter.id} title={`Choose ${parameter.label.toLowerCase()}`}>
                <View style={{ borderRadius: 18, backgroundColor: colors.surface }}>
                  {parameter.values.map((item) => {
                    const reason = traitUnavailableReason(selectedModel!, model, parameter.id, item.value);
                    return (
                      <Tap
                        key={item.value}
                        label={item.label}
                        selected={item.value === value}
                        disabled={busy || !!reason}
                        onPress={() => chooseTrait(parameter.id, item.value)}
                        style={[styles.spread, { paddingHorizontal: 16, minHeight: 50, paddingVertical: 8 }]}
                      >
                        <View style={{ flex: 1, gap: 2 }}>
                          <T>{item.label}</T>
                          {reason ? (
                            <T variant="caption" tone="secondary">
                              {reason}
                            </T>
                          ) : null}
                        </View>
                        {item.value === value && <Icon name="checkmark" size={16} />}
                      </Tap>
                    );
                  })}
                </View>
              </Group>
            );
          })}
          {choosing === "agent" && (
            <Group title="Choose an agent">
              <View
                style={{ borderRadius: 18, backgroundColor: colors.surface }}
              >
                {providers
                  .filter((p) => p.available)
                  .map((p) => (
                    <Tap
                      key={p.kind}
                      label={`Use ${p.display_name}`}
                      selected={kind === p.kind}
                      disabled={busy}
                      onPress={() => void chooseTarget(p)}
                      style={[
                        styles.line,
                        { paddingHorizontal: 16, minHeight: 54 },
                      ]}
                    >
                      <ProviderMark kind={p.kind} size={22} />
                      <View style={{ flex: 1, paddingVertical: 10 }}>
                        <T>{p.display_name}</T>
                        {coordinator && <T variant="caption" tone="secondary">
                          {coordinatorEditsEnforced(p.kind) ? "Can't edit files; delegates edits" : `Edits not blocked on ${p.display_name}`}
                        </T>}
                      </View>
                      {kind === p.kind && <Icon name="checkmark" size={16} />}
                    </Tap>
                  ))}
              </View>
            </Group>
          )}
          {(thread?.subagent || (thread && !idle && !coordinator)) && (
            <T variant="caption" tone="secondary" style={{ marginBottom: 12 }}>
              {thread.subagent
                ? "A subagent uses its parent's agent and account."
                : "Finish or stop the current turn to switch agents or accounts."}
            </T>
          )}
          {coordinator && <T variant="caption" tone="secondary" style={{ marginVertical: 12 }}>
            {idle ? "Changing harnesses keeps this conversation and its agents." : "Finish or stop the current turn before changing the Coordinator’s harness."}
          </T>}
          {choosing === "effort" && (
            <Group title="Choose reasoning effort">
              <View
                style={{ borderRadius: 18, backgroundColor: colors.surface }}
              >
                {efforts.map((e) => (
                  <Tap
                    key={e}
                    label={e || "Default effort"}
                    selected={(effort ?? "") === e}
                    disabled={busy}
                    onPress={() =>
                      void update({ effort: e }).then((saved) => {
                        if (saved) setChoosing(null);
                      })
                    }
                    style={[
                      styles.spread,
                      { paddingHorizontal: 16, minHeight: 50 },
                    ]}
                  >
                    <T style={{ textTransform: "capitalize" }}>
                      {e || "Default"}
                    </T>
                    {(effort ?? "") === e && (
                      <Icon name="checkmark" size={16} />
                    )}
                  </Tap>
                ))}
              </View>
            </Group>
          )}
          {!choosing && (
            <View>
              <Group title="Choose a model">
                <Field
                  label="Find or enter a model"
                  placeholder="Search models or enter an exact ID"
                  value={modelQuery}
                  onChangeText={setModelQuery}
                  autoCapitalize="none"
                  autoCorrect={false}
                  clearButtonMode="while-editing"
                  returnKeyType="search"
                />
                {!visibleModels.length && !customId && (
                  <T
                    variant="caption"
                    tone="secondary"
                    style={{ paddingVertical: 12 }}
                  >
                    No models match your search.
                  </T>
                )}
                <View
                  style={{
                    backgroundColor: colors.surface,
                    borderRadius: 18,
                    overflow: "hidden",
                  }}
                >
                  {visibleModels.map((m) => (
                    <Tap
                      key={m.id}
                      label={multiBackend && m.provider ? `${m.display_name}, ${backendLabel(m.provider)}` : m.display_name}
                      disabled={busy}
                      selected={(selectedModel?.id ?? model ?? "") === m.id}
                      onPress={() =>
                        void update({
                          model: m.id,
                          ...(!m.custom &&
                          (!thread || provider?.supports_effort_switch)
                            ? { effort: m.default_effort ?? "" }
                            : {}),
                        })
                      }
                      style={[
                        styles.spread,
                        {
                          paddingHorizontal: 16,
                          paddingVertical: 12,
                          minHeight: 52,
                          borderBottomWidth: 0.5,
                          borderColor: colors.line,
                        },
                      ]}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <T variant="label">{m.display_name}</T>
                        {multiBackend && !!m.provider && (
                          <T variant="caption" tone="secondary">
                            {backendLabel(m.provider)}
                          </T>
                        )}
                        {!!m.description && (
                          <T variant="caption" tone="secondary" numberOfLines={2}>
                            {m.description}
                          </T>
                        )}
                      </View>
                      {(selectedModel?.id ?? model ?? "") === m.id && (
                        <Icon name="checkmark" size={12} />
                      )}
                    </Tap>
                  ))}
                  {customId && (
                    <Tap
                      label={`Use ${customId}`}
                      disabled={busy}
                      onPress={() => {
                        void update({ model: customId }).then((saved) => {
                          if (saved) {
                            setModelQuery("");
                            Keyboard.dismiss();
                          }
                        });
                      }}
                      style={[styles.spread, { padding: 16, minHeight: 52 }]}
                    >
                      <View style={{ flex: 1, gap: 3 }}>
                        <T variant="label">Use “{customId}”</T>
                        <T variant="caption" tone="secondary">
                          Custom model ID
                        </T>
                      </View>
                      <Icon name="plus" size={16} />
                    </Tap>
                  )}
                </View>
              </Group>
            </View>
          )}
        </>
      )}
      {open === "usage" && (
        <>
          <T variant="caption" selectable>
            {context
              ? `${context.used_tokens.toLocaleString()} / ${context.window_tokens.toLocaleString()} tokens · ${Math.round(fraction * 100)}% used`
              : "The agent has not reported its context window yet."}
          </T>
          {usage?.limits?.map((l) => (
            <View key={l.name} style={{ paddingVertical: 6 }}>
              <T variant="label">
                {l.name} · {Math.round(l.used_percent)}% used
              </T>
              {(l.resets_at || limitPace(l, Date.now())) && (
                <T variant="caption" tone="secondary">
                  {[
                    l.resets_at ? `Resets ${new Date(l.resets_at * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}` : null,
                    limitPace(l, Date.now())?.label,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </T>
              )}
            </View>
          ))}
          {thread && (
            <Tap
              label="Compact conversation"
              disabled={
                busy ||
                thread.status === "running" ||
                thread.status === "awaiting-approval"
              }
              onPress={() => {
                setBusy(true);
                void rpc("threads.compact", { thread_id: thread.id })
                  .then(() => loadThread(thread.id))
                  .catch((e) => setError(errorText(e, "compact the conversation")))
                  .finally(() => setBusy(false));
              }}
            >
              <T variant="label" tone="accent">
                Compact conversation
              </T>
            </Tap>
          )}
        </>
      )}
    </Page>
  );
}
