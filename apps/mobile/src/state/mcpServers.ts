// The MCP gateway on the phone, status only (D15): Settings → Tools lists each server a computer runs and how it is, and a
// thread's Sign in card says where to sign in. The phone never adds, edits, switches or signs in to a server; that is done
// on the computer. Pure, so the words are tested.
import type { McpPeerServerEntry, McpServerEntry, McpServerStatus, McpSignInRequest, McpSignInResolution } from "../../../../packages/kybern-client/src/types.ts";

/** `daemon.info.features` of a daemon with the gateway (`mcp.servers.*`). */
export const MCP_GATEWAY_FEATURE = "mcp.gateway.v1";

/** The desktop's words (GPUIX `mcp/model.ts` `statusLabel`). */
const STATUS: Record<McpServerStatus, string> = {
  connected: "Connected",
  needs_sign_in: "Sign in required",
  failed: "Couldn’t connect",
  not_running: "Starts when needed",
  off: "Off",
  unknown: "Not checked yet",
};

/** "Connected", "Sign in required", …; a status a newer daemon adds reads as not checked. A command that failed couldn't start. */
export function mcpStatusLabel(status: McpServerStatus | string, transport?: "stdio" | "http"): string {
  if (status === "failed" && transport === "stdio") return "Couldn’t start";
  return STATUS[status as McpServerStatus] ?? STATUS.unknown;
}

/** The host (and port) of an address, without its scheme, user, path or query: "mcp.linear.app", "localhost:3000". */
function hostOf(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.trim());
  const authority = match ? match[1]! : url.trim().split(/[/?#]/)[0]!;
  return authority.slice(authority.lastIndexOf("@") + 1);
}

/** What a server is in a few words: its command's name ("npx", "uvx") or its address's host. */
export function mcpServerSummary(entry: Pick<McpServerEntry, "server">): string {
  const transport = entry.server.transport;
  if (transport.type === "http") return hostOf(transport.url);
  const command = transport.command.trim();
  return command.split(/[\\/]/).filter(Boolean).at(-1) ?? command;
}

export interface McpServerRow {
  key: string;
  title: string;
  subtitle: string;
  /** The status, or where to sign in: "Sign in on fedora". */
  value: string;
  /** Switched off: drawn quieter. */
  quiet: boolean;
  /** The server's problem is shown under its row; a sign-in the row already asks for is not repeated. */
  showsProblem: boolean;
}

/** A server's accounts (D10), the default first: "ana@example.test, Work". Empty without accounts. */
export function mcpAccountsLine(server: Pick<McpServerEntry["server"], "accounts" | "default_account">): string {
  const accounts = server.accounts ?? [];
  const first = accounts.find((account) => account.id === server.default_account) ?? accounts[0];
  return first ? [first, ...accounts.filter((account) => account !== first)].map((account) => account.label).join(", ") : "";
}

/** One server's row on `machine` (the `machine_name` of its list). Its accounts, when it has several, replace what it is. */
export function mcpServerRow(entry: McpServerEntry, machine: string): McpServerRow {
  const signIn = entry.status === "needs_sign_in";
  const accounts = (entry.server.accounts?.length ?? 0) > 1 ? mcpAccountsLine(entry.server) : "";
  return {
    key: entry.name,
    title: entry.name,
    subtitle: accounts || mcpServerSummary(entry),
    value: signIn ? `Sign in on ${machine}` : mcpStatusLabel(entry.status, entry.server.transport.type),
    quiet: entry.status === "off",
    showsProblem: !!entry.problem && !signIn && entry.problem.kind !== "mcp_sign_in_required",
  };
}

/** The servers' section heading: "MCP servers on fedora", or plain when the name is unknown. */
export function mcpSectionTitle(machine: string): string {
  return machine.trim() ? `MCP servers on ${machine.trim()}` : "MCP servers";
}

/**
 * A thread's Sign in card as one quiet line, or null when it was dismissed. The sign-in itself happens on a computer:
 * the request's machine, else the machine the thread runs on.
 */
export function mcpSignInLine(
  request: Pick<McpSignInRequest, "server" | "machine_name">,
  resolution: McpSignInResolution | null | undefined,
  threadMachine: string,
): { text: string; done: boolean } | null {
  if (resolution === "dismissed") return null;
  if (resolution === "signed_in") return { text: `Signed in to ${request.server}`, done: true };
  const machine = request.machine_name?.trim() || threadMachine.trim();
  return { text: machine ? `Sign in to ${request.server} on ${machine}` : `Sign in to ${request.server}`, done: false };
}

/** A server another computer shares ("From your other machines"): which computer runs it, its accounts, and its state there. It is
 *  signed in to on that computer, never through this one. */
export function mcpPeerRow(peer: Pick<McpPeerServerEntry, "machine_id" | "machine_name" | "online" | "server">): McpServerRow {
  const signIn = peer.online && peer.server.status === "needs_sign_in";
  const accounts = (peer.server.accounts ?? []).join(", ");
  return {
    key: `${peer.machine_id}:${peer.server.name}`,
    title: peer.server.name,
    subtitle: accounts ? `${peer.machine_name} · ${accounts}` : peer.machine_name,
    value: !peer.online ? "Offline" : signIn ? `Sign in on ${peer.machine_name}` : mcpStatusLabel(peer.server.status, peer.server.transport === "stdio" ? "stdio" : "http"),
    quiet: !peer.online || peer.server.status === "off",
    showsProblem: false,
  };
}
