// Agents proposing MCP servers (`kybern_mcp_propose`, `kybern_mcp_found`) and the card the proposal opens, as both clients
// read them. Contract: `MCP_PROPOSAL_TOOL` and `McpProposalInput` in `types.ts`; the daemon side is
// `orchestrator/mcp_proposals.rs` and `mcp_gateway/propose.rs`.
import { MCP_PROPOSAL_TOOL, type ApprovalDecision, type ApprovalRequest, type JsonValue, type McpProposalInput, type McpServer, type McpVariable } from "./types.ts"
import type { RequestRecord } from "./requestCards.ts"

export type McpProposalToolName = "propose" | "found"

const TOOL_PATTERN = /(?:^|[^a-z0-9])kybern_mcp_(propose|found)$/

/** The Kybern MCP gateway tool a call ran, under any harness's namespacing. */
export function mcpProposalTool(name: string): McpProposalToolName | null {
  const match = TOOL_PATTERN.exec(name.toLowerCase())
  return match ? (match[1] as McpProposalToolName) : null
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

/** The work-log line for a call, from its arguments. */
export function mcpProposalToolLabel(tool: McpProposalToolName, input: JsonValue, complete: boolean): string {
  if (tool === "found") return complete ? "Listed MCP servers in your agents" : "Listing MCP servers in your agents"
  const args = record(input)
  const name = text(args?.name) || text(args?.catalog_id) || text(args?.found)
  if (!name) return complete ? "Proposed an MCP server" : "Proposing an MCP server"
  return complete ? `Proposed MCP server ${name}` : `Proposing MCP server ${name}`
}

// ---- the proposal card ----

type Approvalish = Pick<ApprovalRequest, "tool_name" | "input">

/** The card's input when the approval is an MCP server proposal; null for any other approval or a malformed one. */
export function mcpProposalInput(approval: Approvalish): McpProposalInput | null {
  if (approval.tool_name !== MCP_PROPOSAL_TOOL) return null
  const input = record(approval.input)
  const server = record(input?.server)
  const transport = record(server?.transport)
  if (!input || !server || !transport || typeof input.name !== "string" || (transport.type !== "http" && transport.type !== "stdio")) return null
  const catalog = record(input.catalog)
  return {
    name: input.name,
    server: server as unknown as McpProposalInput["server"],
    target: text(input.target),
    reason: text(input.reason),
    catalog: catalog && typeof catalog.id === "string"
      ? { id: catalog.id, name: text(catalog.name) || catalog.id, description: text(catalog.description), auth: text(catalog.auth) }
      : null,
    found_in: text(input.found_in) || null,
    variables: Array.isArray(input.variables) ? input.variables.filter((name): name is string => typeof name === "string") : [],
    sign_in: input.sign_in === true,
  }
}

/** What the card calls the server: the catalog's name ("Sentry"), else its list name. */
export function mcpProposalTitle(input: Pick<McpProposalInput, "name" | "catalog">): string {
  return input.catalog?.name || input.name
}

/** The service signs in with a token the person pastes (GitHub): Approve opens that step first. */
export function mcpProposalNeedsToken(input: Pick<McpProposalInput, "catalog">): boolean {
  return input.catalog?.auth === "token"
}

// `${NAME}`, `${env:NAME}` and `${NAME:-default}`, as the daemon reads them (`mcp_gateway/vars.rs`).
const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g

function referenceNames(value: string): string[] {
  return [...value.matchAll(REFERENCE)].map((match) => match[1]!)
}

function secretValues(server: Pick<McpServer, "transport">): McpVariable[] {
  return (server.transport.type === "http" ? server.transport.headers : server.transport.env) ?? []
}

/** The values the card asks for: each `${NAME}` in a header or env value. What the person types takes the reference's
 *  place and the daemon keeps it in its secret store. A reference in the address, command or arguments is still read
 *  from the environment Kybern runs in (an argument is never secret). */
export function mcpProposalSecretNames(input: Pick<McpProposalInput, "server" | "catalog">): string[] {
  if (mcpProposalNeedsToken(input)) return []
  const names: string[] = []
  for (const variable of secretValues(input.server)) {
    if (variable.value_redacted) continue
    for (const name of referenceNames(variable.value)) if (!names.includes(name)) names.push(name)
  }
  return names
}

/** Why a typed value can't be kept, or null. The daemon expands saved values too, so `${` would read as a variable. */
export function mcpProposalValueProblem(value: string): string | null {
  return value.includes("${") ? "A value can't contain ${. Paste the key itself." : null
}

/** The proposed server with each typed value in place of its reference, marked secret so the daemon keeps it in its
 *  secret store (as Settings → Tools saves a secret header). A blank value leaves its reference as it was. */
export function mcpProposalFilled(server: McpServer, values: Readonly<Record<string, string>>): McpServer {
  const typed = Object.entries(values).map(([name, value]) => [name, value.trim()] as const).filter(([, value]) => value)
  if (!typed.length) return server
  const fill = (variable: McpVariable): McpVariable => {
    if (variable.value_redacted) return variable
    let value = variable.value
    for (const [name, typedValue] of typed) {
      value = value.replace(REFERENCE, (whole, reference: string) => (reference === name ? typedValue : whole))
    }
    return value === variable.value ? variable : { ...variable, value, secret: true }
  }
  const transport = server.transport.type === "http"
    ? { ...server.transport, headers: (server.transport.headers ?? []).map(fill) }
    : { ...server.transport, env: (server.transport.env ?? []).map(fill) }
  return { ...server, transport }
}

/** The card's one line under the name: the catalog's description, else what it runs. */
export function mcpProposalSubtitle(input: McpProposalInput): string {
  if (input.catalog?.description) return input.catalog.description
  if (input.found_in) return `From ${input.found_in}'s settings`
  return input.server.transport.type === "http" ? "Remote server" : "Runs on this computer"
}

/** The quiet notes under the address: the variables it reads, and the sign-in after approval. `fields`: the card has a
 *  field for each `mcpProposalSecretNames` value (the desktop); without them (the phone) the agent asks after adding. */
export function mcpProposalNotes(input: McpProposalInput, { fields = false }: { fields?: boolean } = {}): string[] {
  const notes: string[] = []
  const asked = mcpProposalSecretNames(input)
  const vars = (input.variables ?? []).filter((name) => !asked.includes(name))
  if (vars.length) notes.push(`Reads ${vars.join(", ")} from the environment`)
  if (asked.length && !fields) notes.push(`Asks for ${asked.join(", ")} after adding`)
  if (mcpProposalNeedsToken(input)) notes.push("Asks for a personal access token")
  else if (input.sign_in) notes.push(`Asks you to sign in to ${mcpProposalTitle(input)} after adding`)
  return notes
}

export type McpProposalOutcome = "pending" | "added" | "dismissed" | "ended"

/** Why the daemon closes a card nobody answered. */
const TURN_ENDED = "turn ended"

export function mcpProposalOutcome(decision: ApprovalDecision | null): McpProposalOutcome {
  if (!decision) return "pending"
  if (decision.decision === "deny") return decision.reason === TURN_ENDED ? "ended" : "dismissed"
  return "added"
}

/** The one line a settled card leaves: "✓ Added **Sentry** · mcp.sentry.dev", "Dismissed Sentry". Null while it still waits. */
export function mcpProposalRecord(input: McpProposalInput, decision: ApprovalDecision | null, live = true): RequestRecord | null {
  const outcome = mcpProposalOutcome(decision)
  if (outcome === "pending" && live) return null
  const title = mcpProposalTitle(input)
  if (outcome === "added") {
    const detail = input.server.transport.type === "http" ? host(input.server.transport.url) : input.server.transport.command
    return { glyph: "check", parts: [{ text: "Added " }, { text: title, strong: true }], ...(detail ? { detail } : {}), tone: "done" }
  }
  if (outcome === "dismissed") return { glyph: "cross", parts: [{ text: `Dismissed ${title}` }], tone: "declined" }
  return { glyph: "cross", parts: [{ text: "Proposal ended: the agent stopped before you answered" }], tone: "ended" }
}

function host(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
