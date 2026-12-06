import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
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
  Button,
  Icon,
  T,
  Tap,
  styles,
  ErrorBanner,
  Page,
  type IconName,
} from "../ui/primitives";
import { SectionFooter } from "../ui/List";
import { Segmented } from "../ui/Segmented";
import { CSS_EASE_OUT, DURATION } from "../components/liquid/motion";
import { EffortControl, ModelPicker, OptionRow, OptionTile } from "./ModelPicker";
import { effortLabel, effortOptions } from "./modelPickerModel";
import { ProviderMark } from "../ui/ProviderMark";
import { GlassPill, useGlass } from "../ui/glass";
import { useLayout } from "../state/layout";
import { radius, space, useTheme } from "../ui/theme";
import type { ThreadState } from "../state/transcript";
import {
  catalogBackends,
  changeTrait,
  findModel,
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

export type ComposerSection = "model" | "permissions" | "usage";

const MODE_ICON: Record<PermissionMode, IconName> = {
  supervised: "hand.raised",
  "accept-edits": "pencil",
  auto: "sparkle",
  "full-access": "lock.open",
};

/** A labelled gauge: name and value on one line, a 6 pt bar, then one quiet line. */
function Meter({
  title,
  value,
  fraction,
  detail,
  warn,
  selectable,
}: {
  title: string;
  value: string;
  fraction: number;
  detail?: string | null;
  warn?: boolean;
  selectable?: boolean;
}) {
  const { colors } = useTheme();
  const pct = Math.max(0, Math.min(1, fraction)) * 100;
  return (
    <View style={{ gap: space.sm, paddingVertical: space.md }}>
      <View style={[styles.spread, { alignItems: "baseline" }]}>
        <T variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
          {title}
        </T>
        <T variant="label" tone={warn ? "warning" : "secondary"} style={{ fontVariant: ["tabular-nums"] }}>
          {value}
        </T>
      </View>
      <View
        accessible={false}
        style={{ height: 6, borderRadius: 3, overflow: "hidden", backgroundColor: colors.raised }}
      >
        <View style={{ width: `${pct}%`, height: 6, borderRadius: 3, backgroundColor: warn ? colors.warning : colors.ink }} />
      </View>
      {detail ? (
        <T variant="caption" tone="secondary" selectable={selectable}>
          {detail}
        </T>
      ) : null}
    </View>
  );
}

/** A caption naming the control under it ("Reasoning effort"). */
function ControlLabel({ children }: { children: string }) {
  return (
    <T variant="caption" tone="secondary" accessibilityRole="header">
      {children}
    </T>
  );
}

/**
 * The Agent & model sheet:
 *
 *   AgentCard        the agent's mark, name, model · effort; tap to switch agent,
 *                    the account row when it has several
 *   Segmented        Model · Permissions · Usage (Usage inside a thread)
 *   Model            EffortControl, model traits, ModelPicker
 *   Permissions      OptionRows with the moving checkmark, the lock note
 *   Usage            Meters for the context window and each plan limit, Compact
 */
export function ComposerOptions({
  thread,
  section: open,
  onSection,
}: {
  thread?: Thread | null;
  section: ComposerSection;
  onSection: (section: ComposerSection) => void;
}) {
  const draft = useDraft();
  const usage = useThreadValue(thread?.id ?? "", selectUsage);
  const { colors, dark } = useTheme();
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
  // Which inline list is open inside the agent card.
  const [choosing, setChoosing] = useState<"agent" | "account" | null>(null);
  const [error, setError] = useState("");
  const coordinator = !!thread?.coordinator_project_id;
  const idle = !thread || thread.status === "idle" || thread.status === "failed";
  // A provider subagent's harness and model belong to its parent.
  const canSwitchAgent = !thread?.subagent && idle;
  // One harness can route the same model name through several backends.
  const multiBackend = catalogBackends(provider?.models ?? []).length > 1;
  const variant = selectedVariant(selectedModel, model);
  const efforts =
    (variant?.efforts?.length ? variant.efforts : selectedModel?.efforts) ??
    provider?.supported_efforts ??
    [];
  const traits = selectedModel?.parameters ?? [];
  const values = traitValues(selectedModel, model);
  const accounts = provider?.instances ?? [];
  const agentName = provider?.display_name ?? providerDisplayName(kind);
  const modelName = selectedModel?.display_name || model || "Agent default";
  const summary = [modelName, effort ? effortLabel(effort) : null].filter(Boolean).join(" · ");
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
    if (changed) void update({ model: changed.id });
  };
  const tabs: { value: ComposerSection; label: string }[] = [
    { value: "model", label: "Model" },
    { value: "permissions", label: "Permissions" },
    ...(thread ? [{ value: "usage" as const, label: "Usage" }] : []),
  ];
  const divider = { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line };
  return (
    <Page>
      {/* The agent: who answers, with what model and effort. Tap to switch. */}
      <View style={{ borderRadius: radius.lg, backgroundColor: colors.card, paddingHorizontal: space.lg }}>
        <Tap
          label={`Agent: ${agentName}, ${summary}${canSwitchAgent ? ". Choose agent" : ""}`}
          disabled={busy || !canSwitchAgent}
          dimWhenDisabled={false}
          expanded={canSwitchAgent ? choosing === "agent" : undefined}
          feedback={canSwitchAgent ? "highlight" : "none"}
          onPress={() => setChoosing(choosing === "agent" ? null : "agent")}
          style={{ flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: space.lg }}
        >
          <View
            style={{
              width: 48,
              height: 48,
              borderRadius: radius.md,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: dark ? colors.raised : colors.surface,
              boxShadow: dark ? undefined : "0 1px 3px #00000014",
            }}
          >
            <ProviderMark kind={kind} size={28} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <T variant="headline" numberOfLines={1}>
              {agentName}
            </T>
            <T variant="subhead" tone="secondary" numberOfLines={1}>
              {summary}
            </T>
          </View>
          {canSwitchAgent && (
            <Animated.View
              style={{
                transform: [{ rotate: choosing === "agent" ? "180deg" : "0deg" }],
                transitionProperty: "transform",
                transitionDuration: DURATION.state,
                transitionTimingFunction: CSS_EASE_OUT,
              }}
            >
              <Icon name="chevron.down" size={13} color={colors.muted} />
            </Animated.View>
          )}
        </Tap>
        {choosing === "agent" && (
          <View style={[divider, { paddingVertical: space.xs }]}>
            {providers
              .filter((p) => p.available)
              .map((p) => (
                <OptionRow
                  key={p.kind}
                  title={p.display_name}
                  label={`Use ${p.display_name}`}
                  detail={
                    coordinator
                      ? coordinatorEditsEnforced(p.kind)
                        ? "Can't edit files; delegates edits"
                        : `Edits not blocked on ${p.display_name}`
                      : null
                  }
                  leading={<OptionTile kind={p.kind} />}
                  checked={kind === p.kind}
                  disabled={busy}
                  onPress={() => void chooseTarget(p)}
                />
              ))}
          </View>
        )}
        {accounts.length > 1 && provider && (
          <View style={divider}>
            <Tap
              label={`Account: ${accountLabel(instance, ran)}${canSwitchAgent ? ". Choose account" : ""}`}
              disabled={busy || !canSwitchAgent}
              dimWhenDisabled={false}
              expanded={canSwitchAgent ? choosing === "account" : undefined}
              feedback={canSwitchAgent ? "highlight" : "none"}
              onPress={() => setChoosing(choosing === "account" ? null : "account")}
              style={[styles.spread, { minHeight: 48 }]}
            >
              <T variant="label" tone="secondary">
                Account
              </T>
              <View style={[styles.line, { gap: space.xs }]}>
                <T variant="label">{accountLabel(instance, ran)}</T>
                {canSwitchAgent && <Icon name="chevron.up.chevron.down" size={13} color={colors.muted} />}
              </View>
            </Tap>
            {choosing === "account" &&
              accounts.map((item) => (
                <OptionRow
                  key={item}
                  title={accountLabel(item, ran)}
                  label={`Use ${accountLabel(item, ran)}`}
                  leading={<OptionTile icon="person.crop.circle" />}
                  checked={item === instance}
                  disabled={busy}
                  onPress={() => void chooseTarget(provider, item)}
                />
              ))}
          </View>
        )}
      </View>
      {(thread?.subagent || (thread && !idle && !coordinator)) && (
        <T variant="caption" tone="secondary" style={{ marginTop: space.sm }}>
          {thread.subagent
            ? "A subagent uses its parent's agent and account."
            : "Finish or stop the current turn to switch agents or accounts."}
        </T>
      )}
      {coordinator && (
        <T variant="caption" tone="secondary" style={{ marginTop: space.sm }}>
          {idle ? "Changing harnesses keeps this conversation and its agents." : "Finish or stop the current turn before changing the Coordinator’s harness."}
        </T>
      )}
      <View style={{ marginTop: space.xl, marginBottom: space.xl }}>
        <Segmented label="Agent options" options={tabs} value={open} onChange={onSection} />
      </View>
      <ErrorBanner error={error} />
      {open === "model" && (
        <>
          {effortOptions(efforts).length > 0 && (
            <View style={{ gap: space.sm, marginBottom: space.xl }}>
              <ControlLabel>Reasoning effort</ControlLabel>
              <EffortControl efforts={efforts} value={effort} disabled={busy} onChange={(next) => void update({ effort: next })} />
            </View>
          )}
          {traits.map((parameter) => {
            const toggle = parameterSwitch(parameter);
            const value = values[parameter.id] ?? parameter.default;
            if (toggle) {
              const reason = traitUnavailableReason(selectedModel!, model, parameter.id, value === toggle.on ? toggle.off : toggle.on);
              return (
                <View key={parameter.id} style={[styles.spread, { minHeight: 48, marginBottom: space.lg }]}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <T variant="label">{parameter.label}</T>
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
              );
            }
            const options = parameter.values.map((item) => ({
              value: item.value,
              label: item.label,
              reason: traitUnavailableReason(selectedModel!, model, parameter.id, item.value),
            }));
            const reason = options.find((item) => item.reason)?.reason;
            return (
              <View key={parameter.id} style={{ gap: space.sm, marginBottom: space.xl }}>
                <ControlLabel>{parameter.label}</ControlLabel>
                <Segmented
                  compact
                  label={parameter.label}
                  options={options.map((item) => ({ value: item.value, label: item.label, disabled: !!item.reason }))}
                  value={value}
                  disabled={busy}
                  onChange={(next) => chooseTrait(parameter.id, next)}
                />
                {reason ? (
                  <T variant="caption" tone="muted">
                    {reason}
                  </T>
                ) : null}
              </View>
            );
          })}
          <ModelPicker
            kind={kind}
            catalog={provider?.models ?? []}
            selected={model}
            disabled={busy}
            showBackend={multiBackend}
            onChoose={(m) =>
              void update({
                model: m.id,
                ...(!m.custom && (!thread || provider?.supports_effort_switch)
                  ? { effort: m.default_effort ?? "" }
                  : {}),
              })
            }
            onCustom={(id) => update({ model: id })}
          />
        </>
      )}
      {open === "permissions" && (
        <>
          {permissionChoices(kind, thread?.provider_session_id)
            .filter((m) => (kind === "cursor" && !!thread?.provider_session_id && !thread.provider_session_id.startsWith("cursor-sdk:")) || provider?.supported_permission_modes.includes(m.value))
            .map((m) => (
              <OptionRow
                key={m.value}
                title={m.label}
                detail={m.detail}
                detailLines={2}
                leading={<OptionTile icon={MODE_ICON[m.value]} tint={m.value === "full-access" ? colors.warning : undefined} />}
                checked={mode === m.value}
                disabled={busy || locked}
                onPress={() => {
                  void update({ permission_mode: m.value }).then((saved) => {
                    if (saved) router.back();
                  });
                }}
              />
            ))}
          <SectionFooter>
            {permissionLockNote(provider ?? kind) ??
              (thread ? "Applies from the agent's next action in this thread." : "Applies to the next chat you start.")}
          </SectionFooter>
        </>
      )}
      {open === "usage" && (
        <>
          <Meter
            title="Context"
            value={context ? `${Math.round(fraction * 100)}% used` : "Not reported"}
            fraction={fraction}
            warn={fraction >= 0.85}
            selectable
            detail={
              context
                ? `${context.used_tokens.toLocaleString()} / ${context.window_tokens.toLocaleString()} tokens`
                : "The agent has not reported its context window yet."
            }
          />
          {usage?.limits?.map((l) => {
            const pace = limitPace(l, Date.now());
            return (
              <Meter
                key={l.name}
                title={l.name}
                value={`${Math.round(l.used_percent)}% used`}
                fraction={l.used_percent / 100}
                warn={l.used_percent >= 85}
                detail={
                  [
                    l.resets_at
                      ? `Resets ${new Date(l.resets_at * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`
                      : null,
                    pace?.label,
                  ]
                    .filter(Boolean)
                    .join(" · ") || null
                }
              />
            );
          })}
          {thread && (
            <View style={{ marginTop: space.lg, alignItems: "flex-start" }}>
              <Button
                size="medium"
                icon="arrow.down.right.and.arrow.up.left"
                busy={busy}
                disabled={thread.status === "running" || thread.status === "awaiting-approval"}
                onPress={() => {
                  setBusy(true);
                  void rpc("threads.compact", { thread_id: thread.id })
                    .then(() => loadThread(thread.id))
                    .catch((e) => setError(errorText(e, "compact the conversation")))
                    .finally(() => setBusy(false));
                }}
              >
                Compact conversation
              </Button>
            </View>
          )}
        </>
      )}
    </Page>
  );
}
