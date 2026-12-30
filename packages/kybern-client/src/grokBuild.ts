// Grok Build is one agent with two names on the wire. Cursor was renamed Grok Build, so `cursor` is its provider kind (stored
// threads, accounts and defaults keep it); an older daemon also reports `grok-build`, xAI's first CLI. Lists a person sees show
// one row; stored provider lists and threads keep both kinds, so an older daemon's threads still find their models.
import type { PermissionMode, ProviderKind } from "./types.ts";
import { PROVIDER_DISPLAY_NAME } from "./types.ts";

export const GROK_BUILD_KIND = "cursor" satisfies ProviderKind;
export const isGrokBuild = (kind: string | null | undefined): boolean => kind === "cursor" || kind === "grok-build";

/** The kind that stands for an agent in a filter or a count: both of Grok Build's names are one agent. */
export const agentKind = (kind: ProviderKind): ProviderKind => (isGrokBuild(kind) ? GROK_BUILD_KIND : kind);

/** The one-line installer a terminal sheet types and never runs; it also replaces version 1 and Cursor's CLI. `platform` is Node's. */
export function grokInstallCommand(platform: string): string {
  return platform === "win32" ? "irm https://x.ai/cli/unified/install.ps1 | iex" : "curl -fsSL https://x.ai/cli/unified/install.sh | bash";
}

/** A daemon's agents under the names this client uses: an older one still calls `cursor` by its former name. */
export const namedAgents = <T extends { kind: ProviderKind; display_name: string }>(agents: readonly T[]): T[] =>
  agents.map((agent) => (isGrokBuild(agent.kind) && agent.display_name !== PROVIDER_DISPLAY_NAME[agent.kind] ? { ...agent, display_name: PROVIDER_DISPLAY_NAME[agent.kind] } : agent));

/**
 * `items` with one row for Grok Build. Of the two an older daemon reports, the one that can run stays; when both or neither can,
 * the one in use (`current`: a thread's agent or the default), else `cursor`.
 */
export function oneGrokBuild<T extends { kind: ProviderKind }>(
  items: readonly T[],
  { current, usable = (item) => (item as { available?: boolean }).available !== false }: { current?: string | null | undefined; usable?: (item: T) => boolean } = {},
): T[] {
  const own = items.filter((item) => isGrokBuild(item.kind));
  if (new Set(own.map((item) => item.kind)).size < 2) return [...items];
  const ready = own.filter(usable);
  const from = ready.length ? ready : own;
  const kept = (from.find((item) => item.kind === current) ?? from.find((item) => item.kind === GROK_BUILD_KIND) ?? from[0]!).kind;
  return items.filter((item) => !isGrokBuild(item.kind) || item.kind === kept);
}

/** A conversation Cursor's SDK started: it continues in that format, with the two modes it has. */
const SDK_SESSION = "cursor-sdk:";
const SDK_MODES: readonly PermissionMode[] = ["auto", "full-access"];

/**
 * The permission modes of one thread, where they differ from what its agent reports: an SDK conversation has two whatever the
 * agent offers, and a Cursor CLI conversation has all of them even where an older daemon reports the SDK's two. `null` otherwise.
 */
export function sessionPermissionModes(kind: string | null | undefined, sessionId: string | null | undefined): readonly PermissionMode[] | null {
  if (kind !== GROK_BUILD_KIND || !sessionId) return null;
  return sessionId.startsWith(SDK_SESSION) ? SDK_MODES : ["supervised", "accept-edits", "auto", "full-access"];
}

/** The environment variable a pasted API key belongs in: xAI's own keys have theirs, every other key is a Grok or Cursor one. */
export const grokBuildKeyVariable = (key: string): "XAI_API_KEY" | "CURSOR_API_KEY" => (/^xai-/i.test(key.trim()) ? "XAI_API_KEY" : "CURSOR_API_KEY");
