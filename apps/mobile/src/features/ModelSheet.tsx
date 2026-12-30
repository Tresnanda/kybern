// The model sheet: which agent account answers and with which model and effort.
// The composer's Agent & model sheet, Thread setup and a Coordinator role's model
// all draw it.
//
//   ┌ rail ┐┌ panel ─────────────────────────────┐
//   │  📌  ││ Codex                              │  title: the agent ("Pinned"), 20 pt
//   │ ──── ││ ( ⌕ Search models               )  │  34 pt
//  ▌│[◎]   ││ ░ GPT-6.2 Sol                  📍 ░ │  the current model: soft highlight
//   │[✳]M  ││   GPT-6.2 Astra                📍   │  15 pt name, 12 pt line, 40–44 pt rows
//   │[✳]W  ││   GPT-6.1 Sol                  📌   │
//   └──────┘└────────────────────────────────────┘
//   ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░  the list fades out (no hairline)
//    (⚡)              High                   ↺      fast · effort · reset, one 28 pt line
//   (●══●══◯──●──●)                                  the effort slider, 30 pt row, 26 pt thumb
//
// A light picker, not a page: it opens at a medium detent (58 %), a 20 pt
// title, 40–44 pt rows on a 56 pt rail of 40 pt tiles, and grows to full height
// when dragged or searched. On Android the title and search drag the sheet like
// its grabber, and so does the list from its top (`SheetScrollArea`). Small visuals keep 44 pt targets through hitSlop.
//
// Favourites are pins, never stars (the owner banned star glyphs, 2026-12). The
// rail lists the agent accounts of the machine the chat runs on, one tile per
// real account (`modelSheetAccounts.ts`), under a Pinned tile; an agent with
// several carries each account's initial in a badge. Tapping a tile
// only switches the list; choosing a model commits the agent, account and model
// together through the caller's switching code. The bar works on the committed
// model and hides what the model doesn't offer.
import { signedInOf } from "../../../../packages/kybern-client/src/machineAgents";
import { oneGrokBuild } from "../../../../packages/kybern-client/src/grokBuild";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Keyboard, Platform, ScrollView, StyleSheet, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SheetDragArea, SheetScrollArea, useSheetExpand } from "../ui/AndroidNavigation";
import { ProgressiveEdge } from "../ui/glass";
import {
  backendLabel,
  catalogBackends,
  changeTrait,
  findModel,
  isFastParameter,
  parameterSwitch,
  selectedVariant,
  traitUnavailableReason,
  traitValues,
  type ModelChoice,
} from "../../../../packages/kybern-client/src/models";
import type { SandboxSignInRows } from "../../../../packages/kybern-client/src/sandboxAgentChoice";
import { RECOIL, SELECT } from "../components/liquid/motion";
import { accountLabel } from "../state/accountLabel";
import { useMachineAccounts } from "../state/machineAccounts";
import type { ProviderMachine } from "../state/providerSource";
import { providerDisplayName, type ProviderKind, type ProviderModel, type ProviderStatus } from "../state/protocol";
import { MenuButton } from "../ui/ActionMenu";
import { haptics } from "../ui/haptics";
import { Icon, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { SPACE_SWATCHES } from "../ui/SpaceTile";
import { showToast } from "../ui/Toast";
import { radius, space, useTheme } from "../ui/theme";
import { EffortSlider } from "./EffortSlider";
import { effortSteps, sliderIndex } from "./effortSliderModel";
import { toggleFavoriteModel, useFavoriteModels } from "./favoriteModels";
import { favoriteModel, isStarred, type Favorite } from "./favoriteModelsModel";
import { SlimSearch } from "./ModelPicker";
import { effortLabel, modelPickerRows } from "./modelPickerModel";
import { railAccounts } from "./modelSheetAccounts";

export type SheetTarget = { kind: ProviderKind; instance: string };

/** The model sheet opens at this phone detent and grows to full height when dragged or searched. */
export const MODEL_SHEET_DETENT = 0.58;

const RAIL = 56;
const TILE = 40;
const TILE_RADIUS = radius.sm + 2;
/** The selected ring: a 2 pt stroke inside the tile's own edge, so it shares the tile's corner and leaves the rail's edge clear. */
const RING = 2;
/** The account badge: a 16 pt disc cut out of the tile's corner by a 2 pt ring in the rail's colour. */
const BADGE = 16;
const BADGE_CUT = 2;
/** The indicator bar on the rail's edge: 3 pt, then 5 pt of rail before the tile (8 pt: (RAIL - TILE) / 2). */
const BAR = 3;
const RAIL_TOP = 8;
/** The short divider under Pinned: a hairline with 8 pt above and below. */
const RAIL_DIVIDER = 17;
const RAIL_GAP = 8;
/** Grows a 40 pt tile to a 44 pt target. */
const TILE_SLOP = (44 - TILE) / 2;
/** Where the list meets the search above it and the bar below: it dissolves, never a hard line. */
const LIST_EDGE = 12;
const ANDROID = Platform.OS === "android";

type RailTile = {
  key: string;
  target: SheetTarget;
  provider: ProviderStatus;
  /** The account as a person reads it ("BeMe Claude", an email); null before the machine answers. */
  account: string | null;
  /** The account's initial and colour, when the agent has several accounts. */
  badge?: { initial: string; color?: string };
};

const targetKey = (t: SheetTarget) => `${t.kind}:${t.instance}`;

/**
 * The pin toggle at a row's end. Pinning gives a light haptic and the pin pops
 * from 0.85 to 1: critically damped on iOS, with the liquid-gooey recoil on
 * Android. Reduce Motion changes it at once. A 36 pt box, 44 pt with its slop.
 */
function PinToggle({ pinned, name, onToggle, disabled }: { pinned: boolean; name: string; onToggle: () => void; disabled?: boolean }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const style = useAnimatedStyle(() => ({ transform: [{ scale: scale.get() }] }));
  return (
    <Tap
      label={pinned ? `Unpin ${name}` : `Pin ${name}`}
      selected={pinned}
      disabled={disabled}
      feedback="none"
      hitSlop={4}
      onPress={() => {
        haptics.threshold();
        if (!reduced) {
          scale.set(0.85);
          scale.set(withSpring(1, ANDROID ? RECOIL : SELECT));
        }
        onToggle();
      }}
      style={{ width: 36, height: 36, minHeight: 36, minWidth: 36, alignItems: "center" }}
    >
      <Animated.View style={style}>
        <Icon name={pinned ? "pin.fill" : "pin"} size={16} color={pinned ? colors.accent : colors.muted} />
      </Animated.View>
    </Tap>
  );
}

/** One model row: the name, an optional line, the pin. The current model sits on a soft highlight. */
function ModelRow({
  title,
  detail,
  leading,
  current,
  disabled,
  onPress,
  label,
  trailing,
}: {
  title: string;
  detail?: string | null;
  leading?: ReactNode;
  current?: boolean;
  disabled?: boolean;
  onPress: () => void;
  label?: string;
  trailing?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label ?? title}
      selected={current}
      disabled={disabled}
      feedback="highlight"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 40,
        paddingVertical: 3,
        paddingStart: 12,
        paddingEnd: 2,
        borderRadius: radius.sm,
        backgroundColor: current ? colors.raised : undefined,
      }}
    >
      {leading}
      <View style={{ flex: 1 }}>
        <T variant="subhead" numberOfLines={1} style={{ fontSize: 15, lineHeight: 20 }}>
          {title}
        </T>
        {detail ? (
          <T variant="caption" tone="secondary" numberOfLines={1} style={{ fontSize: 12, lineHeight: 16 }}>
            {detail}
          </T>
        ) : null}
      </View>
      {trailing ?? <View style={{ width: 36 }} />}
    </Tap>
  );
}

/**
 * The account's initial on a 16 pt disc in the tile's bottom-end corner. Its 2 pt ring takes the rail's colour, so it
 * cuts cleanly through the tile and the selected ring instead of sitting on them.
 */
function AccountBadge({ initial, color, cut }: { initial: string; color?: string; cut: string }) {
  const { colors } = useTheme();
  const swatch = color ? SPACE_SWATCHES[color as keyof typeof SPACE_SWATCHES] : undefined;
  const outer = BADGE + BADGE_CUT * 2;
  // The disc's centre sits on the selected ring's corner arc, 45° out from the corner's centre: it reads as part of the
  // corner, and its outer edge stays 2 pt inside the rail (8 + 35.8 + 10 = 53.8 of 56).
  const arc = TILE_RADIUS - RING / 2;
  const centre = TILE - TILE_RADIUS + arc * Math.SQRT1_2;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        start: centre - outer / 2,
        top: centre - outer / 2,
        width: outer,
        height: outer,
        borderRadius: outer / 2,
        borderWidth: BADGE_CUT,
        borderColor: cut,
        backgroundColor: swatch?.fill ?? colors.secondary,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <T
        variant="caption"
        maxFontSizeMultiplier={1}
        style={{
          color: swatch?.fg ?? colors.background,
          fontWeight: "700",
          fontSize: 10,
          lineHeight: 12,
          includeFontPadding: false,
          textAlign: "center",
        }}
      >
        {initial}
      </T>
    </View>
  );
}

function RailButton({
  label,
  selected,
  dimmed,
  onPress,
  children,
  badge,
}: {
  label: string;
  selected: boolean;
  dimmed?: boolean;
  onPress: () => void;
  children: ReactNode;
  /** Drawn above the selected ring. */
  badge?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <Tap label={label} selected={selected} onPress={onPress} hitSlop={TILE_SLOP} style={{ width: TILE, height: TILE, minWidth: TILE, minHeight: TILE }}>
      <View
        style={{
          width: TILE,
          height: TILE,
          borderRadius: TILE_RADIUS,
          backgroundColor: colors.raised,
          alignItems: "center",
          justifyContent: "center",
          opacity: dimmed ? 0.4 : 1,
        }}
      >
        {children}
      </View>
      {selected && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            start: 0,
            end: 0,
            bottom: 0,
            borderRadius: TILE_RADIUS,
            borderWidth: RING,
            borderColor: colors.ink,
          }}
        />
      )}
      {badge ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: dimmed ? 0.4 : 1 }]}>{badge}</View> : null}
    </Tap>
  );
}

export function ModelSheet({
  providers,
  current,
  onChoose,
  onCustom,
  onEffort,
  onVariant,
  lockedReason,
  includeDefault = true,
  head,
  detailFor,
  ran = false,
  busy = false,
  notice,
  embedded = false,
  machine,
  sandbox = false,
  sandboxSignIns,
}: {
  /** The agents of the machine the thread runs on. */
  providers: readonly ProviderStatus[];
  /** Where `providers` came from (`useProviders`' argument): the rail lists that machine's accounts. */
  machine?: ProviderMachine;
  /** The committed agent account, model and effort; null when nothing is chosen (a Coordinator role on its default). */
  current: (SheetTarget & { model?: string | null; effort?: string | null }) | null;
  /** Commit: this agent account with this model ("" for Agent default). */
  onChoose: (target: SheetTarget, model: ModelChoice) => void;
  /** An exact model ID typed into the search. Resolve `false` to keep the query. */
  onCustom: (target: SheetTarget, id: string) => void | Promise<boolean | void>;
  /** Change the committed model's effort ("" is the default); the effort area hides without it. */
  onEffort?: (effort: string) => void;
  /** Change a trait (fast, 1M context): the variant id to use. */
  onVariant?: (modelId: string) => void;
  /** Why another agent or account can't be chosen now; null when it can. */
  lockedReason?: string | null;
  includeDefault?: boolean;
  /** A row above the list (the Coordinator's "Use the default"). */
  head?: ReactNode;
  /** One line under an agent's name (the Coordinator's edit rule). */
  detailFor?: (provider: ProviderStatus) => string | null;
  /** The thread already ran: an unnamed own login reads "CLI account". */
  ran?: boolean;
  busy?: boolean;
  /** An error or note above the list. */
  notice?: ReactNode;
  /** Inside a page (Thread setup) instead of filling a sheet. */
  embedded?: boolean;
  /** The thread runs in a sandbox: `providers` are the agents it runs, each with one sign-in and none of the computer's accounts. */
  sandbox?: boolean;
  /** The sign-in that was chosen for the thread's sandbox, by agent. */
  sandboxSignIns?: SandboxSignInRows;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  // The colour the sheet is drawn in: Android's sheet is `surface`, iOS's form sheet and Thread setup the page.
  const sheetTone = ANDROID && !embedded ? "surface" : "background";
  const favorites = useFavoriteModels();
  const machineAccounts = useMachineAccounts(machine);
  const accounts = sandbox ? null : machineAccounts;
  const keyboard = useKeyboardState((state) => state.isVisible);

  const currentKind = current?.kind;
  const currentInstance = current?.instance;
  const tiles = useMemo<RailTile[]>(
    () =>
      oneGrokBuild(providers, { current: currentKind, usable: (provider) => provider.available && signedInOf(provider.kind, accounts) !== false }).flatMap((provider) => {
        const own = railAccounts(provider, accounts, {
          current: provider.kind === currentKind ? currentInstance : null,
          ran,
        });
        const several = own.length > 1;
        return own.map((account) => ({
          key: targetKey({ kind: provider.kind, instance: account.instance }),
          target: { kind: provider.kind, instance: account.instance },
          provider,
          account: sandbox ? (sandboxSignIns?.[provider.kind]?.[0]?.name ?? null) : accounts ? account.name : null,
          ...(several && account.initial ? { badge: { initial: account.initial, color: account.color } } : {}),
        }));
      }),
    [providers, accounts, sandbox, sandboxSignIns, ran, currentKind, currentInstance],
  );
  /** The account's name for a login, wherever it is shown. */
  const accountName = (kind: string, instance: string) =>
    tiles.find((t) => t.target.kind === kind && t.target.instance === instance)?.account ?? null;
  const severalAccounts = (kind: string) => tiles.filter((t) => t.target.kind === kind).length > 1;
  const currentKey = current ? targetKey(current) : null;
  const firstKey = (tiles.find((t) => t.provider.available) ?? tiles[0])?.key ?? "favorites";
  const [viewing, setViewing] = useState<string>(() =>
    currentKey && tiles.some((t) => t.key === currentKey) ? currentKey : firstKey,
  );
  // The agents can arrive after the sheet opens: settle on the current one then.
  useEffect(() => {
    if (viewing !== "favorites" && !tiles.some((t) => t.key === viewing))
      setViewing(currentKey && tiles.some((t) => t.key === currentKey) ? currentKey : firstKey);
  }, [tiles, viewing, currentKey, firstKey]);
  const [query, setQuery] = useState("");
  useEffect(() => setQuery(""), [viewing]);
  const expandSheet = useSheetExpand();
  const listY = useSharedValue(0);
  const listRef = useAnimatedRef<Animated.ScrollView>();
  const onListScroll = useAnimatedScrollHandler((event) => {
    listY.set(event.contentOffset.y);
  });
  // The tapped row takes the highlight at once; the committed model replaces it
  // when the save lands (or the save ends without changing it).
  const [picked, setPicked] = useState<string | null>(null);
  const committed = current ? `${targetKey(current)}:${current.model ?? ""}` : null;
  useEffect(() => setPicked(null), [committed]);
  useEffect(() => {
    if (!busy) setPicked(null);
  }, [busy]);
  const choose = (target: SheetTarget, model: ModelChoice) => {
    setPicked(`${targetKey(target)}:${model.id}`);
    onChoose(target, model);
  };
  // The detent under the finger while the slider is dragged.
  const [previewEffort, setPreviewEffort] = useState<string | null>(null);

  const tile = tiles.find((t) => t.key === viewing);
  const viewingCurrent = !!tile && tile.key === currentKey;
  const locked = (t: RailTile | undefined) => !!t && !!lockedReason && t.key !== currentKey;

  // The rail's indicator bar slides to the selected tile.
  const index = viewing === "favorites" ? -1 : tiles.findIndex((t) => t.key === viewing);
  const barY = index < 0 ? RAIL_TOP : RAIL_TOP + TILE + RAIL_DIVIDER + index * (TILE + RAIL_GAP);
  const bar = useSharedValue(barY);
  useEffect(() => {
    bar.set(withSpring(barY, SELECT));
  }, [barY, bar]);
  const barStyle = useAnimatedStyle(() => ({ transform: [{ translateY: bar.get() + (TILE - 20) / 2 }] }));
  const railTone = colors[sheetTone];

  const openTile = (t: RailTile) => {
    if (!t.provider.available) {
      showToast(`Set up ${t.provider.display_name} on your computer to use it here`);
      return;
    }
    setViewing(t.key);
  };

  // ---- the committed model, for the bar ----
  const currentProvider = current ? providers.find((p) => p.kind === current.kind) : undefined;
  const selectedModel = current ? findModel(currentProvider?.models ?? [], current.model) : undefined;
  const variant = selectedVariant(selectedModel, current?.model);
  const steps = effortSteps(
    (variant?.efforts?.length ? variant.efforts : selectedModel?.efforts) ?? currentProvider?.supported_efforts ?? [],
  );
  const shown = sliderIndex(steps, current?.effort, selectedModel?.default_effort);
  const parameters = selectedModel?.parameters ?? [];
  const values = traitValues(selectedModel, current?.model);
  const fastParameter = parameters.find(isFastParameter);
  const fastSwitch = fastParameter ? parameterSwitch(fastParameter) : null;
  const fastOn = !!fastParameter && !!fastSwitch && (values[fastParameter.id] ?? fastParameter.default) === fastSwitch.on;
  const fastReason =
    fastParameter && fastSwitch && selectedModel
      ? traitUnavailableReason(selectedModel, current?.model, fastParameter.id, fastOn ? fastSwitch.off : fastSwitch.on)
      : null;
  const otherTraits = parameters.filter((p) => p !== fastParameter);
  const effortShown = !!onEffort && steps.length > 0;
  const fastShown = !!onVariant && !!fastParameter && !!fastSwitch;
  const traitsShown = !!onVariant && otherTraits.length > 0;
  const barShown = (effortShown || fastShown || traitsShown) && !(keyboard && !embedded);
  const chooseTrait = (parameterId: string, next: string) => {
    if (!selectedModel || !onVariant) return;
    const changed = changeTrait(selectedModel, current?.model, parameterId, next);
    if (changed) onVariant(changed.id);
  };

  // ---- the list ----
  const multiBackend = tile ? catalogBackends(tile.provider.models ?? []).length > 1 : false;
  const picker = tile
    ? modelPickerRows(tile.provider.models ?? [], viewingCurrent ? current?.model : null, query, { includeDefault })
    : null;
  const favoriteRows = favorites
    // In a sandbox, a pin of an agent or account that doesn't run there isn't offered.
    .filter((favorite) => !sandbox || tiles.some((t) => t.target.kind === favorite.kind && t.target.instance === favorite.instance))
    .map((favorite) => {
      const provider = providers.find((p) => p.kind === favorite.kind);
      const model = provider ? favoriteModel(favorite, provider.models ?? []) : undefined;
      return { favorite, provider, model };
    })
    .filter(({ favorite, provider, model }) => {
      if (!query.trim()) return true;
      const q = query.trim().toLowerCase();
      return [model?.display_name, favorite.id, provider?.display_name].some((s) => s?.toLowerCase().includes(q));
    });
  const chooseFavorite = (favorite: Favorite, model: ProviderModel | undefined) => {
    choose(
      { kind: favorite.kind as ProviderKind, instance: favorite.instance },
      model ?? { id: favorite.id, display_name: favorite.id, custom: true },
    );
  };
  const applyCustom = (id: string) => {
    if (!tile) return;
    void Promise.resolve(onCustom(tile.target, id)).then((saved) => {
      if (saved === false) return;
      setQuery("");
      Keyboard.dismiss();
    });
  };

  const title = viewing === "favorites" ? "Pinned" : (tile?.provider.display_name ?? providerDisplayName(current?.kind ?? ""));
  const subtitle =
    viewing === "favorites"
      ? null
      : [
          tile?.account ?? (tile && severalAccounts(tile.target.kind) ? accountLabel(tile.target.instance, ran && viewingCurrent) : null),
          tile && detailFor ? detailFor(tile.provider) : null,
        ]
          .filter(Boolean)
          .join(" · ") || null;

  const list = (
    <Animated.ScrollView
      ref={listRef}
      onScroll={onListScroll}
      // The sheet moves under a drag from the top, so the list doesn't stretch there.
      overScrollMode={embedded ? "auto" : "never"}
      scrollEventThrottle={16}
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingHorizontal: space.sm, paddingTop: LIST_EDGE, paddingBottom: space.lg, gap: 2 }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      nestedScrollEnabled
    >
      {head}
      {notice}
      {tile && locked(tile) && (
        <T variant="footnote" tone="secondary" style={{ paddingHorizontal: 14, paddingBottom: space.sm }}>
          {lockedReason}
        </T>
      )}
      {viewing === "favorites" ? (
        favoriteRows.length ? (
          favoriteRows.map(({ favorite, provider, model }) => {
            const name = model?.display_name ?? favorite.id;
            const agent = provider?.display_name ?? providerDisplayName(favorite.kind as ProviderKind);
            const account = provider && severalAccounts(favorite.kind) ? (accountName(favorite.kind, favorite.instance) ?? accountLabel(favorite.instance, ran)) : null;
            const isCurrent = picked
              ? picked === `${favorite.kind}:${favorite.instance}:${model?.id ?? favorite.id}`
              : !!current &&
              current.kind === favorite.kind &&
              current.instance === favorite.instance &&
              (model ? findModel(provider?.models ?? [], current.model)?.id === model.id : current.model === favorite.id);
            const blocked = !provider?.available || (!!lockedReason && `${favorite.kind}:${favorite.instance}` !== currentKey);
            return (
              <ModelRow
                key={`${favorite.kind}:${favorite.instance}:${favorite.id}`}
                title={name}
                detail={[agent, account].filter(Boolean).join(" · ")}
                label={`${name}, ${agent}${account ? `, ${account}` : ""}`}
                leading={<ProviderMark kind={favorite.kind as ProviderKind} size={16} />}
                current={isCurrent}
                disabled={busy || blocked}
                onPress={() => chooseFavorite(favorite, model)}
                trailing={
                  <PinToggle
                    pinned
                    name={name}
                    onToggle={() => toggleFavoriteModel(favorite.kind, favorite.instance, model ?? { id: favorite.id })}
                  />
                }
              />
            );
          })
        ) : (
          <T variant="footnote" tone="secondary" style={{ paddingHorizontal: 14, paddingVertical: space.md }}>
            {query.trim() ? "No pinned models match your search." : "Pin a model to keep it here."}
          </T>
        )
      ) : tile && picker ? (
        <>
          {!picker.rows.length && !picker.customId && (
            <T variant="footnote" tone="secondary" style={{ paddingHorizontal: 14, paddingVertical: space.md }}>
              No models match your search.
            </T>
          )}
          {picker.rows.map((model) => {
            const backend = multiBackend && model.provider ? backendLabel(model.provider) : null;
            const description = model.description && model.description !== model.display_name ? model.description : null;
            const isCurrent = picked ? picked === `${tile.target.kind}:${tile.target.instance}:${model.id}` : viewingCurrent && picker.selectedId === model.id;
            return (
              <ModelRow
                key={model.id || "agent-default"}
                title={model.display_name}
                detail={[backend, description].filter(Boolean).join(" · ") || null}
                label={backend ? `${model.display_name}, ${backend}` : model.display_name}
                current={isCurrent}
                disabled={busy || locked(tile)}
                onPress={() => choose(tile.target, model)}
                trailing={
                  model.id ? (
                    <PinToggle
                      pinned={isStarred(favorites, tile.target.kind, tile.target.instance, model as ProviderModel)}
                      name={model.display_name}
                      onToggle={() => toggleFavoriteModel(tile.target.kind, tile.target.instance, model as ProviderModel)}
                    />
                  ) : undefined
                }
              />
            );
          })}
          {picker.customId && (
            <ModelRow
              title={`Use “${picker.customId}”`}
              detail="Custom model ID"
              label={`Use ${picker.customId}`}
              disabled={busy || locked(tile)}
              onPress={() => applyCustom(picker.customId!)}
            />
          )}
        </>
      ) : null}
    </Animated.ScrollView>
  );

  const body = (
    <View style={{ flex: 1 }}>
      <View style={{ flex: 1, flexDirection: "row" }}>
        {/* The rail: Pinned, then every agent account. */}
        <View style={{ width: RAIL, borderEndWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
          <ScrollView
            showsVerticalScrollIndicator={false}
            nestedScrollEnabled
            contentContainerStyle={{ alignItems: "center", paddingTop: RAIL_TOP, paddingBottom: space.lg }}
          >
            <Animated.View
              pointerEvents="none"
              style={[{ position: "absolute", start: 0, top: 0, width: BAR, height: 20, borderTopEndRadius: BAR, borderBottomEndRadius: BAR, backgroundColor: colors.ink }, barStyle]}
            />
            <RailButton label="Pinned models" selected={viewing === "favorites"} onPress={() => setViewing("favorites")}>
              <Icon name="pin.fill" size={18} color={colors.accent} />
            </RailButton>
            <View style={{ width: 24, height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginVertical: (RAIL_DIVIDER - 1) / 2 }} />
            <View style={{ gap: RAIL_GAP }}>
              {tiles.map((t) => {
                const account = t.badge ? (t.account ?? accountLabel(t.target.instance, ran && t.key === currentKey)) : null;
                return (
                  <RailButton
                    key={t.key}
                    label={`${t.provider.display_name}${sandbox && t.account ? `, ${t.account} sign-in` : account ? `, ${account}` : ""}${t.provider.available ? "" : ", not set up"}`}
                    selected={viewing === t.key}
                    dimmed={!t.provider.available || locked(t)}
                    onPress={() => openTile(t)}
                    badge={t.badge ? <AccountBadge initial={t.badge.initial} color={t.badge.color} cut={railTone} /> : undefined}
                  >
                    <ProviderMark kind={t.target.kind} size={20} />
                  </RailButton>
                );
              })}
            </View>
          </ScrollView>
        </View>
        {/* The panel: the agent's name, the search and its models. */}
        <View style={{ flex: 1 }}>
          <SheetDragArea>
            <View style={{ paddingHorizontal: 14, paddingTop: embedded ? space.xs : space.sm, paddingBottom: space.xs, gap: 6 }}>
              <View>
                <T
                  variant="title"
                  accessibilityRole="header"
                  numberOfLines={1}
                  style={{ fontSize: 20, lineHeight: 25, letterSpacing: -0.3, fontWeight: "700" }}
                >
                  {title}
                </T>
                {subtitle ? (
                  <T variant="caption" tone="secondary" numberOfLines={2} style={{ fontSize: 12, lineHeight: 16 }}>
                    {subtitle}
                  </T>
                ) : null}
              </View>
              <SlimSearch
                value={query}
                onChangeText={setQuery}
                onFocus={expandSheet}
                placeholder="Search models"
                height={34}
                onSubmit={() => {
                  if (picker?.customId && !picker.rows.length) applyCustom(picker.customId);
                }}
              />
            </View>
          </SheetDragArea>
          <View style={{ flex: 1 }}>
            {embedded ? list : <SheetScrollArea y={listY} scrollRef={listRef}>{list}</SheetScrollArea>}
            <ProgressiveEdge edge="top" height={LIST_EDGE} tone={sheetTone} blur={false} scrollY={listY} />
            {barShown && <ProgressiveEdge edge="bottom" height={LIST_EDGE * 2} tone={sheetTone} blur={false} />}
          </View>
        </View>
      </View>
      {barShown && (
        <View
          style={{
            paddingHorizontal: space.lg,
            paddingTop: space.xs,
            paddingBottom: embedded || ANDROID ? space.sm : Math.max(insets.bottom, space.sm),
            gap: space.xs,
          }}
        >
          {traitsShown && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
              {otherTraits.map((parameter) => {
                const value = values[parameter.id] ?? parameter.default;
                const label = parameter.values.find((v) => v.value === value)?.label ?? value;
                return (
                  <MenuButton
                    key={parameter.id}
                    label={`${parameter.label}: ${label}. Change`}
                    title={parameter.label}
                    radius={radius.full}
                    hitSlop={{ top: 8, bottom: 8 }}
                    disabled={busy}
                    items={parameter.values.map((item) => {
                      const reason = selectedModel ? traitUnavailableReason(selectedModel, current?.model, parameter.id, item.value) : null;
                      return {
                        title: item.label,
                        checked: item.value === value,
                        disabled: !!reason,
                        subtitle: reason ?? undefined,
                        onPress: () => chooseTrait(parameter.id, item.value),
                      };
                    })}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: space.md, borderRadius: radius.full, backgroundColor: colors.raised }}>
                      <T variant="footnote" tone="secondary">
                        {parameter.label}
                      </T>
                      <T variant="footnote">{label}</T>
                      <Icon name="chevron.up.chevron.down" size={9} color={colors.muted} />
                    </View>
                  </MenuButton>
                );
              })}
            </View>
          )}
          <View style={{ flexDirection: "row", alignItems: "center", height: 28 }}>
            {fastShown ? (
              <Tap
                label={fastOn ? `${fastParameter!.label}, on. Turn off` : `${fastParameter!.label}, off. Turn on`}
                selected={fastOn}
                disabled={busy || !!fastReason}
                onPress={() => {
                  haptics.select();
                  chooseTrait(fastParameter!.id, fastOn ? fastSwitch!.off : fastSwitch!.on);
                }}
                hitSlop={8}
                style={{ width: 28, height: 28, minHeight: 28, minWidth: 28, alignItems: "center" }}
              >
                <View style={{ width: 28, height: 28, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: fastOn ? colors.accent : colors.accentSoft }}>
                  <Icon name={fastOn ? "bolt.fill" : "bolt"} size={14} color={fastOn ? colors.onAccent : colors.accent} />
                </View>
              </Tap>
            ) : (
              <View style={{ width: 28 }} />
            )}
            <View style={{ flex: 1, alignItems: "center" }}>
              {effortShown ? (
                <T variant="label" tone="accent" accessibilityElementsHidden importantForAccessibility="no" style={{ fontWeight: "600" }}>
                  {previewEffort ? effortLabel(previewEffort) : shown.isDefault ? "Default" : effortLabel(steps[shown.index]!)}
                </T>
              ) : fastReason ? (
                <T variant="footnote" tone="muted" numberOfLines={1}>
                  {fastReason}
                </T>
              ) : null}
            </View>
            {effortShown ? (
              <Tap
                label="Reset effort to the default"
                disabled={busy || shown.isDefault}
                onPress={() => onEffort!("")}
                hitSlop={8}
                style={{ width: 28, height: 28, minHeight: 28, minWidth: 28, alignItems: "center" }}
              >
                <Icon name="arrow.counterclockwise" size={15} color={colors.secondary} />
              </Tap>
            ) : (
              <View style={{ width: 28 }} />
            )}
          </View>
          {effortShown && (
            <EffortSlider
              steps={steps}
              index={shown.index}
              isDefault={shown.isDefault}
              onPreview={setPreviewEffort}
              labelFor={effortLabel}
              disabled={busy}
              onChange={(effort) => onEffort!(effort)}
            />
          )}
        </View>
      )}
    </View>
  );
  // The iOS form sheet keeps the list above the keyboard; Android's sheet already does.
  return embedded || ANDROID ? (
    body
  ) : (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
      {body}
    </KeyboardAvoidingView>
  );
}
