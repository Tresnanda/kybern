// Usage: each agent's plan limits (live from the computer), then what turns cost.
import { useEffect, useState } from "react";
import type { ProviderLimits, UsageSummaryResult } from "../../state/protocol";
import { PROVIDER_DISPLAY_NAME, providerDisplayName} from "../../state/protocol";
import { useAccounts, loadAccounts } from "../../state/accounts";
import { count, estimateText, processedTokens } from "../../state/format";
import { activeEnvironment, currentClient, errorText } from "../../state/runtime";
import { settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { limitCards, loadUsageLimits, useUsageLimits } from "../../state/usage";
import { ListRow, SectionHeader } from "../../ui/List";
import { Empty, ErrorBanner, T, Tap } from "../../ui/primitives";
import { ProviderMark } from "../../ui/ProviderMark";
import { View } from "react-native";
import { useTheme } from "../../ui/theme";
import { Section } from "./common";
import { SandboxCost } from "./SandboxCost";
import { limitLabel, resetsLabel, staleLabel, usedPercent } from "./labels";
import { UsageRing } from "./UsageRing";
import { limitPace } from "../../../../../packages/kybern-client/src/limitPace";

type Group = "provider" | "model" | "day";

export function UsageSettings() {
  const online = useSettingsLive();
  const choice = useSettingsChoice();
  const machine = choice?.machineId;
  // The computer these limits are read on: the one Settings shows, else the one the phone is at.
  const computer = choice?.name ?? activeEnvironment()?.name ?? currentClient()?.info?.hostname;
  const { limits, error, loading } = useUsageLimits();
  const { accounts } = useAccounts();
  useEffect(() => {
    if (!online) return;
    void loadUsageLimits(true);
    void loadAccounts();
  }, [online, machine]);
  const cards = limitCards(limits).filter((card) => card.limits.length);
  const now = Date.now();
  const title = (card: ProviderLimits) => {
    const agent = providerDisplayName(card.provider) ?? card.provider;
    const account = card.instance
      ? accounts.find((a) => a.provider.kind === card.provider && a.provider.instance === card.instance)?.name
      : null;
    return [account ? `${agent} · ${account}` : agent, card.plan].filter(Boolean).join(" · ");
  };
  const footer = (card: ProviderLimits) =>
    limits?.refreshing?.includes(card.provider)
      ? "Updating…"
      : (staleLabel(card.stale, { agent: providerDisplayName(card.provider) ?? card.provider, computer }) ?? (card.updated_at ? `Updated ${new Date(card.updated_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : null));
  return (
    <>
      <ErrorBanner error={error} onRetry={() => void loadUsageLimits(true)} />
      {cards.length === 0 ? (
        <View style={{ marginBottom: 26 }}>
          <SectionHeader title="Plan limits" first />
          <Empty
            variant="inline"
            title={!online ? "Connect your computer to see plan limits." : loading ? "Reading plan limits…" : "No agent has reported plan limits yet."}
          />
        </View>
      ) : (
        cards.map((card, index) => (
          <Section key={`${card.provider}:${card.instance ?? ""}`} title={title(card)} first={index === 0} footer={footer(card)}>
            {card.limits.map((limit) => {
              const percent = usedPercent(limit);
              const pace = limitPace(limit, now);
              const subtitle = [resetsLabel(limit.resets_at, now), pace?.label].filter(Boolean).join(" · ");
              return (
                <ListRow
                  key={limit.name + limit.window_minutes}
                  title={limitLabel(limit, card.provider)}
                  subtitle={subtitle || undefined}
                  leading={<UsageRing percent={percent} evenLeft={pace?.evenLeft} />}
                  meta={percent === null ? "—" : `${Math.round(percent)}%`}
                  label={[`${limitLabel(limit, card.provider)}, ${percent === null ? "unknown" : `${Math.round(percent)} percent used`}`, pace?.label].filter(Boolean).join(", ")}
                />
              );
            })}
          </Section>
        ))
      )}
      <Cost />
      <SandboxCost />
    </>
  );
}

function Cost() {
  const online = useSettingsLive();
  const machine = useSettingsChoice()?.machineId;
  const { colors } = useTheme();
  const [group, setGroup] = useState<Group>("provider");
  const [usage, setUsage] = useState<UsageSummaryResult>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!online) return;
    let live = true;
    settingsRpc("usage.summary", { group_by: group })
      .then((value) => {
        if (!live) return;
        setUsage(value);
        setError("");
      })
      .catch((e) => live && setError(errorText(e, "load plan limits")));
    return () => {
      live = false;
    };
  }, [online, machine, group]);
  if (!online) return null;
  // Every token the agents processed, cache reads and writes included.
  const tokens = (row: UsageSummaryResult["total"]) => count(processedTokens(row), "token");
  // A priced row with turns left out says how many, as the total does.
  const rowSubtitle = (row: UsageSummaryResult["total"]) => {
    const estimate = estimateText(row);
    const left = !estimate.missing && estimate.unpriced > 0 ? ` · ${count(estimate.unpriced, "turn")} not priced` : "";
    return `${count(row.turns, "turn")} · ${tokens(row)}${left}`;
  };
  const rowTitle = (key: string) =>
    group === "provider" ? (providerDisplayName(key as keyof typeof PROVIDER_DISPLAY_NAME) ?? key) : key;
  // September's Usage group: the total in heading size, text chips to group by, a row per group.
  return (
    <>
      <ErrorBanner error={error} />
      {usage ? (
        <Section title="Cost" footer={costFooter(usage)}>
          <ListRow
            title="API estimate"
            subtitle={`${count(usage.total.turns, "turn")} · ${tokens(usage.total)}`}
            trailing={
              <T variant="heading" tone={estimateText(usage.total).missing ? "secondary" : undefined} style={{ fontVariant: ["tabular-nums"] }}>
                {estimateText(usage.total).text}
              </T>
            }
          />
          <View style={{ flexDirection: "row", gap: 8 }}>
            {(
              [
                ["provider", "Agent"],
                ["model", "Model"],
                ["day", "Day"],
              ] as const
            ).map(([value, label]) => (
              <Tap
                key={value}
                label={`Group cost by ${label.toLowerCase()}`}
                selected={group === value}
                onPress={() => setGroup(value)}
                style={{ paddingHorizontal: 12, borderRadius: 16, backgroundColor: group === value ? colors.raised : undefined }}
              >
                <T variant="caption" tone="secondary">
                  {label}
                </T>
              </Tap>
            ))}
          </View>
          {usage.rows.map((row) => (
            <ListRow
              key={row.key}
              title={rowTitle(row.key)}
              leading={group === "provider" && row.key in PROVIDER_DISPLAY_NAME ? <ProviderMark kind={row.key as keyof typeof PROVIDER_DISPLAY_NAME} size={20} /> : undefined}
              subtitle={rowSubtitle(row)}
              trailing={
                <T variant="caption" tone={estimateText(row).missing ? "secondary" : undefined} style={{ fontVariant: ["tabular-nums"] }}>
                  {estimateText(row).text}
                </T>
              }
            />
          ))}
        </Section>
      ) : null}
    </>
  );
}

/** What the estimate is, and the turns it leaves out: the same meanings as the desktop's Usage page. */
function costFooter(usage: UsageSummaryResult): string {
  const unpriced = estimateText(usage.total).unpriced;
  const partial = usage.total.figures?.partial_turns ?? 0;
  return [
    "At API prices, not your bill. Tokens include cache reads and writes.",
    unpriced > 0 ? `${count(unpriced, "turn")} not priced.` : null,
    partial > 0 ? `${count(partial, "partial turn")}: counts may be low.` : null,
    usage.unreadable_turns ? `${count(usage.unreadable_turns, "turn")} couldn’t be read, so the totals may be low.` : null,
  ]
    .filter(Boolean)
    .join(" ");
}
