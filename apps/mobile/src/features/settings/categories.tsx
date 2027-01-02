// The Settings categories, in September's two groups ("On this phone", "On
// <computer>"): which group each sits in, its icon, the current value the root
// list shows, and the page that renders it. Categories added since September
// (accounts, delegation, connectors, computer use) join the computer's group.
import { useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { router } from "expo-router";
import type { ReactNode } from "react";
import { useAccounts } from "../../state/accounts";
import { useConnectDirectory } from "../../state/connectAccount";
import { count } from "../../state/format";
import { machinesSummary } from "../../machines/labels";
import { activeEnvironment, useApp, useMachineView, usePrimaryPhase } from "../../state/runtime";
import { useSettings } from "../../state/settings";
import type { IconName } from "../../ui/primitives";
import { textScaleLabel } from "../../ui/textScale";
import { useTextScale, useTheme } from "../../ui/theme";
import { AccessSettings } from "./Access";
import { AccountsSettings } from "./Accounts";
import { AgentsSettings } from "./Agents";
import { APPEARANCE_LABELS, AppearanceSettings } from "./Appearance";
import { AppUpdatesSettings, appVersion } from "./AppUpdates";
import { MachinesSettings } from "./Machines";
import { ConnectSettings } from "./Connect";
import { ComputerUseSettingsPage } from "./ComputerUse";
import { DelegationSettings } from "./Delegation";
import { GeneralSettings } from "./General";
import { IntegrationsSettings } from "./Integrations";
import { SystemSettings } from "./System";
import { UsageSettings } from "./Usage";

export type CategoryId =
  | "appearance"
  | "computers"
  | "connect"
  | "updates"
  | "general"
  | "agents"
  | "delegation"
  | "schedules"
  | "accounts"
  | "usage"
  | "integrations"
  | "computer"
  | "system"
  | "access";

export type Category = { id: CategoryId; title: string; icon: IconName; subtitle: string };

export const TITLES: Record<CategoryId, string> = {
  appearance: "Appearance",
  computers: "Machines",
  connect: "Kybern Connect",
  updates: "App updates",
  general: "Thread defaults",
  agents: "Agents",
  delegation: "Delegation",
  schedules: "Schedules",
  accounts: "Accounts",
  usage: "Usage",
  integrations: "Tools",
  computer: "Computer use",
  system: "Background & updates",
  access: "Access",
};

/** Old links used "defaults" for General. */
export const categoryOf = (value: string | undefined): CategoryId =>
  value === "defaults" ? "general" : value && value in TITLES ? (value as CategoryId) : "appearance";

/** The two groups of the root list, with each row's current value. */
export function useCategories(): { phone: Category[]; computer: Category[]; computerName: string } {
  const app = useApp();
  const { appearance } = useTheme();
  const { textScale } = useTextScale();
  const { settings } = useSettings();
  const { accounts, loaded } = useAccounts();
  const login = useConnectDirectory()?.account.login;
  const environment = activeEnvironment();
  const machines = useMachineView().machines;
  // The machine Settings shows: the computer the phone is at, or another live one while it is away (#245).
  const choice = useSettingsChoice();
  const live = useSettingsLive();
  const open = app.pairedStatus === "open";
  const phase = usePrimaryPhase();
  const connection = !environment ? "Not connected" : open ? "Connected" : phase === "offline" ? "Offline" : "Connecting";
  const phone: Category[] = [
    { id: "appearance", title: TITLES.appearance, icon: "circle.lefthalf.filled", subtitle: textScale === 1 ? APPEARANCE_LABELS[appearance] : `${APPEARANCE_LABELS[appearance]} · Text ${textScaleLabel(textScale)}` },
    {
      id: "computers",
      title: TITLES.computers,
      icon: "laptopcomputer",
      subtitle: machines.length > 1 ? machinesSummary(machines.map((m) => m.status)) : environment ? `${environment.name} · ${connection}` : "Not connected",
    },
    { id: "connect", title: TITLES.connect, icon: "point.topleft.down.to.point.bottomright.curvepath", subtitle: login ?? "Not signed in" },
    { id: "updates", title: TITLES.updates, icon: "arrow.down.circle", subtitle: "Check for updates to Kybern on this phone" },
  ];
  const computerUse = live && settings ? (settings.computer_use.enabled ? "On" : "Off") : null;
  const computer: Category[] = [
    { id: "general", title: TITLES.general, icon: "slider.horizontal.3", subtitle: "Permissions, worktrees, notifications" },
    { id: "agents", title: TITLES.agents, icon: "brain.head.profile", subtitle: "Models and configuration" },
    {
      id: "accounts",
      title: TITLES.accounts,
      icon: "person.crop.circle",
      subtitle: live && loaded && accounts.length ? `Sign-ins for each agent · ${count(accounts.length, "account")}` : "Sign-ins for each agent",
    },
    { id: "delegation", title: TITLES.delegation, icon: "person.2", subtitle: "Coordinator, helper agents and limits" },
    { id: "schedules", title: TITLES.schedules, icon: "calendar.badge.clock", subtitle: "Run an agent at set times" },
    { id: "usage", title: TITLES.usage, icon: "chart.bar", subtitle: "Costs, tokens, and plan limits" },
    { id: "integrations", title: TITLES.integrations, icon: "puzzlepiece.extension", subtitle: "MCP servers, plugins and connectors" },
    {
      id: "computer",
      title: TITLES.computer,
      icon: "display",
      subtitle: computerUse ? `Let agents use apps on the computer · ${computerUse}` : "Let agents use apps on the computer",
    },
    { id: "system", title: TITLES.system, icon: "arrow.clockwise", subtitle: "Power, idle limits, and versions" },
    { id: "access", title: TITLES.access, icon: "lock.shield", subtitle: "Paired devices and Tailscale" },
  ];
  return { phone, computer, computerName: choice?.name ?? environment?.name ?? "Your computer" };
}

/** A category's page: only its groups; the host supplies the scroll view. */
export function SettingsBody({ category }: { category: CategoryId }): ReactNode {
  switch (category) {
    case "appearance":
      return <AppearanceSettings />;
    case "computers":
      return <MachinesSettings />;
    case "connect":
      return <ConnectSettings />;
    case "updates":
      return <AppUpdatesSettings />;
    case "general":
      return <GeneralSettings />;
    case "agents":
      return <AgentsSettings />;
    case "delegation":
      return <DelegationSettings />;
    case "schedules":
      // Its own page (it lists every machine's schedules): the rail opens it, so there is no body here.
      return null;
    case "accounts":
      return <AccountsSettings />;
    case "usage":
      return <UsageSettings />;
    case "integrations":
      return <IntegrationsSettings />;
    case "computer":
      return <ComputerUseSettingsPage />;
    case "system":
      return <SystemSettings />;
    case "access":
      return <AccessSettings />;
  }
}

/** Open a category on the phone, where each is its own page. */
export function openCategory(id: CategoryId) {
  if (id === "updates") router.push("/app-updates");
  else if (id === "schedules") router.push("/schedules");
  else if (id === "integrations") router.push("/integrations");
  else router.push({ pathname: "/settings-detail", params: { category: id } });
}
