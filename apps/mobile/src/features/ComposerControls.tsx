import { useState, type ReactNode } from "react";
import { View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { router } from "expo-router";
import { setDraft, useDraft } from "../state/draft";
import { useComposerMachine } from "../state/machineProviders";
import { useComposerAgents } from "../state/sandboxSignIns";
import { accountLabel } from "../state/accountLabel";
import { limitPace } from "../../../../packages/kybern-client/src/limitPace";
import { onlyFullAccess, permissionLockNote } from "../../../../packages/kybern-client/src/permissionModes";
import { showToast } from "../ui/Toast";
import { failedToast } from "../ui/failedToast";
import type { CoordinatorSwitchHarnessParams, PermissionMode, Thread } from "../state/protocol";
import { coordinatorEditsEnforced } from "../../../../packages/kybern-client/src/coordinator";
import { errorText, loadThread, refresh, rpc, useThreadValue } from "../state/runtime";
import { Button, Icon, T, Tap, styles, ErrorBanner, type IconName } from "../ui/primitives";
import { SectionFooter } from "../ui/List";
import { OptionRow, OptionTile } from "./ModelPicker";
import { ModelSheet, type SheetTarget } from "./ModelSheet";
import { pillModelName } from "./modelPickerModel";
import { ProviderMark } from "../ui/ProviderMark";
import { GlassPill, useGlass } from "../ui/glass";
import { space, useTheme } from "../ui/theme";
import type { ThreadState } from "../state/transcript";
import { findModel, triggerTraits, type ModelChoice } from "../../../../packages/kybern-client/src/models";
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
export function permissionChoices(kind: string, sessionId?: string | null) {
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
  const { providers } = useComposerAgents(thread);
  const provider = providers.find((p) => p.kind === kind);
  const model = thread ? thread.model : draft.model;
  const effort = thread ? thread.effort : draft.effort;
  // Antigravity on `-p` only runs in Full access, whatever the draft or the last agent had.
  const locked = onlyFullAccess(provider ?? kind);
  const mode = locked ? "full-access" : (thread?.permission_mode ?? draft.permission);
  const selectedModel = findModel(provider?.models ?? [], model);
  const defaultModel = (provider?.models ?? []).find((m) => m.is_default);
  const modelLabel = selectedModel?.display_name || model || defaultModel?.display_name || "Agent default";
  const context = usage?.context;
  // Right after a compaction the size is unknown until the next turn: an empty ring, never the old size.
  const compacted = !!context?.unknown;
  const fraction =
    context && context.window_tokens > 0 && !compacted
      ? Math.max(0, Math.min(1, context.used_tokens / context.window_tokens))
      : 0;
  const effortLabel = effort
    ? effort.charAt(0).toUpperCase() + effort.slice(1)
    : "";
  const traits = triggerTraits(selectedModel, model);
  const traitLabel = [traits.fast ? "Fast" : null, ...traits.labels].filter(Boolean).join(" · ");
  // The provider's mark sits beside the name, so the pill names the model
  // without the brand word ("Haiku 5.5"), never the agent ("Code").
  const compactModel = pillModelName(provider?.models ?? [], model);
  const permissionLabel =
    permissionChoices(kind, thread?.provider_session_id).find((item) => item.value === mode)?.label ?? mode;
  // The pill opens the model sheet, the shield the permission choice, the ring usage.
  function openOptions(section: "model" | "permissions" | "usage") {
    router.push({
      pathname: section === "model" ? "/composer-options" : section === "permissions" ? "/composer-permissions" : "/composer-usage",
      params: thread ? { threadId: thread.id } : {},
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
            compacted
              ? "Context usage unknown until the next turn"
              : context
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

export const MODE_ICON: Record<PermissionMode, IconName> = {
  supervised: "lock",
  "accept-edits": "pencil",
  auto: "checkmark.shield",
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

/**
 * The composer's agent, account, model, effort and permission for a thread or
 * the next new chat, and the one switching code every sheet uses: the draft for a
 * new chat, `threads.target.set` / `threads.update` for a thread, and
 * `coordinator.switch_harness` for a project's Coordinator.
 */
function useComposerTarget(thread?: Thread | null) {
  const draft = useDraft();
  const kind = thread?.provider.kind ?? draft.provider;
  const instance = thread?.provider.instance ?? draft.instance ?? "default";
  const ran = !!thread?.provider_session_id;
  const { providers, sandbox, signInRows } = useComposerAgents(thread);
  const provider = providers.find((p) => p.kind === kind);
  const model = thread ? thread.model : draft.model;
  const effort = thread ? thread.effort : draft.effort;
  // Antigravity on `-p` only runs in Full access, whatever the draft or the last agent had.
  const locked = onlyFullAccess(provider ?? kind);
  const mode = locked ? "full-access" : (thread?.permission_mode ?? draft.permission);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const coordinator = !!thread?.coordinator_project_id;
  const idle = !thread || thread.status === "idle" || thread.status === "failed";
  // A provider subagent's harness and model belong to its parent, and a sandbox keeps the agent it started with.
  const canSwitchAgent = !thread?.subagent && !thread?.sandbox && idle;
  const lockedReason = thread?.subagent
    ? "A subagent uses its parent's agent and account."
    : thread?.sandbox
      ? "This sandbox keeps its agent."
    : canSwitchAgent
      ? null
      : coordinator
        ? "Finish or stop the current turn before changing the Coordinator’s harness."
        : "Finish or stop the current turn to switch agents or accounts.";
  /** `onFail` takes the failure instead of the sheet's banner (a sheet that closed before the save finished). */
  async function act(work: () => Promise<unknown>, onFail?: (cause: unknown) => void) {
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } catch (cause) {
      if (onFail) onFail(cause);
      else setError(errorText(cause, "change that setting"));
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
  async function update(
    patch: { model?: string; effort?: string; permission_mode?: PermissionMode },
    onFail?: (cause: unknown) => void,
  ) {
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
    }, onFail);
  }
  /**
   * Choosing a model commits it. On the same agent account it only changes the
   * model; on another one it switches the agent or account with that model.
   */
  async function choose(target: SheetTarget, choice: ModelChoice) {
    if (busy) return;
    const nextEffort = !choice.custom ? (choice.default_effort ?? "") : "";
    if (target.kind === kind && target.instance === instance) {
      await update({
        model: choice.id,
        ...(!choice.custom && (!thread || provider?.supports_effort_switch) ? { effort: nextEffort } : {}),
      });
      return;
    }
    const next = providers.find((p) => p.kind === target.kind);
    if (!canSwitchAgent || !next?.available) return;
    const permission = next.supported_permission_modes.includes(mode)
      ? mode : next.supported_permission_modes[0] ?? "supervised";
    if (!thread) {
      setDraft({ provider: next.kind, instance: target.instance, model: choice.id, effort: nextEffort, ...(onlyFullAccess(next) ? {} : { permission }) });
      return;
    }
    const picked = { ...(choice.id ? { model: choice.id } : {}), ...(nextEffort ? { effort: nextEffort } : {}) };
    await act(async () => {
      if (coordinator) await switchCoordinator({ provider: target, ...picked, permission_mode: permission });
      else {
        await rpc("threads.target.set", { thread_id: thread.id, target: { provider: target, ...picked }, inherit_account: false });
        await Promise.all([refresh(), loadThread(thread.id)]);
      }
      showToast(
        next.kind === kind
          ? ran && target.instance === "default" ? "Using the CLI account" : `Using the ${accountLabel(target.instance)} account`
          : `Switched to ${next.display_name}`,
      );
    });
  }
  return { kind, instance, ran, providers, sandbox, signInRows, provider, model, effort, mode, locked, busy, setBusy, error, setError, coordinator, idle, lockedReason, update, choose };
}

/**
 * The Agent & model sheet (`ModelSheet`): the rail of agent accounts, the models
 * of the one in view with pinned models, and the fast · effort bar. The permission
 * choice and usage are their own small sheets, opened from the shield and the ring.
 */
export function ComposerOptions({ thread }: { thread?: Thread | null }) {
  const t = useComposerTarget(thread);
  const machine = useComposerMachine(thread);
  return (
    <ModelSheet
      providers={t.providers}
      machine={machine}
      sandbox={t.sandbox}
      sandboxSignIns={t.signInRows}
      current={{ kind: t.kind, instance: t.instance, model: t.model, effort: t.effort }}
      ran={t.ran}
      busy={t.busy}
      lockedReason={t.lockedReason}
      detailFor={
        t.coordinator
          ? (p) => (coordinatorEditsEnforced(p.kind) ? "Can't edit files; delegates edits" : `Edits not blocked on ${p.display_name}`)
          : undefined
      }
      notice={t.error ? <ErrorBanner error={t.error} /> : null}
      onChoose={(target, choice) => void t.choose(target, choice)}
      onCustom={(target, id) =>
        target.kind === t.kind && target.instance === t.instance
          ? t.update({ model: id })
          : t.choose(target, { id, display_name: id, custom: true }).then(() => true)
      }
      onEffort={(effort) => void t.update({ effort })}
      onVariant={(id) => void t.update({ model: id })}
    />
  );
}

/** The permission choice, opened from the composer's shield: each mode, the lock note. */
export function ComposerPermissions({ thread }: { thread?: Thread | null }) {
  const t = useComposerTarget(thread);
  const { colors } = useTheme();
  return (
    <>
      <ErrorBanner error={t.error} />
      {permissionChoices(t.kind, thread?.provider_session_id)
        .filter((m) => (t.kind === "cursor" && !!thread?.provider_session_id && !thread.provider_session_id.startsWith("cursor-sdk:")) || t.provider?.supported_permission_modes.includes(m.value))
        .map((m) => (
          <OptionRow
            key={m.value}
            title={m.label}
            detail={m.detail}
            detailLines={2}
            leading={<OptionTile icon={MODE_ICON[m.value]} tint={m.value === "full-access" ? colors.warning : undefined} />}
            checked={t.mode === m.value}
            disabled={t.busy || t.locked}
            onPress={() => {
              // Close at once and save behind it: the choice is a tap, not a
              // form, and the round trip to the computer shouldn't hold the sheet.
              router.back();
              if (t.mode !== m.value)
                void t.update({ permission_mode: m.value }, (cause) => failedToast(cause, "change permissions"));
            }}
          />
        ))}
      <SectionFooter>
        {permissionLockNote(t.provider ?? t.kind) ??
          (thread ? "Applies from the agent's next action in this thread." : "Applies to the next chat you start.")}
      </SectionFooter>
    </>
  );
}

/** Usage, opened from the composer's context ring: the context window, each plan limit with its pace, Compact. */
export function ComposerUsage({ thread }: { thread: Thread }) {
  const t = useComposerTarget(thread);
  const usage = useThreadValue(thread.id, selectUsage);
  const context = usage?.context;
  const compacted = !!context?.unknown;
  const fraction =
    context && context.window_tokens > 0 && !compacted
      ? Math.min(1, context.used_tokens / context.window_tokens)
      : 0;
  return (
    <>
      <ErrorBanner error={t.error} />
      <Meter
        title="Context"
        value={compacted ? "—" : context ? `${Math.round(fraction * 100)}% used` : "Not reported"}
        fraction={fraction}
        warn={fraction >= 0.85}
        selectable
        detail={
          compacted
            ? "Compacted. The new size shows after the next turn."
            : context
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
      <View style={{ marginTop: space.lg, alignItems: "flex-start" }}>
        <Button
          size="medium"
          icon="arrow.down.right.and.arrow.up.left"
          busy={t.busy}
          disabled={thread.status === "running" || thread.status === "awaiting-approval"}
          onPress={() => {
            t.setBusy(true);
            void rpc("threads.compact", { thread_id: thread.id })
              .then(() => loadThread(thread.id))
              .catch((e) => t.setError(errorText(e, "compact the conversation")))
              .finally(() => t.setBusy(false));
          }}
        >
          Compact conversation
        </Button>
      </View>
    </>
  );
}
