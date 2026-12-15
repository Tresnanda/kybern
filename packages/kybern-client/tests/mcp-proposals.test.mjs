// Agents proposing MCP servers (`kybern_mcp_propose`): the card's words and the line it settles to, as both clients read them.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mcpProposalFilled,
  mcpProposalInput,
  mcpProposalNeedsToken,
  mcpProposalNotes,
  mcpProposalRecord,
  mcpProposalSecretNames,
  mcpProposalTitle,
  mcpProposalTool,
  mcpProposalToolLabel,
  mcpProposalValueProblem,
} from "../src/mcpProposals.ts";
import { toolLine } from "../src/toolActivity.ts";

const sentry = {
  tool_name: "kybern_mcp_proposal",
  input: {
    name: "sentry",
    server: { transport: { type: "http", url: "https://mcp.sentry.dev/mcp" } },
    target: "https://mcp.sentry.dev/mcp",
    reason: "Read the crash behind issue 12",
    catalog: { id: "sentry", name: "Sentry", description: "Investigate errors and releases", auth: "oauth" },
    sign_in: true,
  },
};

test("the card reads the proposal and names the service as the catalog does", () => {
  const input = mcpProposalInput(sentry);
  assert.equal(mcpProposalTitle(input), "Sentry");
  assert.deepEqual(mcpProposalNotes(input), ["Asks you to sign in to Sentry after adding"]);
  assert.equal(mcpProposalInput({ tool_name: "kybern_schedule_proposal", input: sentry.input }), null);
  assert.equal(mcpProposalInput({ tool_name: "kybern_mcp_proposal", input: { name: "x" } }), null, "a malformed card is not drawn");
  const github = mcpProposalInput({ ...sentry, input: { ...sentry.input, name: "github", catalog: { id: "github", name: "GitHub", description: "", auth: "token" }, sign_in: false } });
  assert.ok(mcpProposalNeedsToken(github));
  assert.deepEqual(mcpProposalNotes(github), ["Asks for a personal access token"]);
  const custom = mcpProposalInput({ ...sentry, input: { ...sentry.input, catalog: null, sign_in: false, variables: ["ACME_TOKEN"] } });
  assert.deepEqual(mcpProposalNotes(custom), ["Reads ACME_TOKEN from the environment"]);
});

test("the card asks for each referenced header or env value and keeps it secret in the reference's place", () => {
  const kdi = mcpProposalInput({
    ...sentry,
    input: {
      ...sentry.input,
      name: "kdi",
      catalog: null,
      sign_in: false,
      server: { transport: { type: "http", url: "https://kdi.test/mcp", headers: [{ name: "Authorization", value: "Bearer ${KDI_TOKEN}" }, { name: "X-Team", value: "${env:TEAM}" }] } },
      variables: ["KDI_TOKEN", "TEAM"],
    },
  });
  assert.deepEqual(mcpProposalSecretNames(kdi), ["KDI_TOKEN", "TEAM"]);
  assert.deepEqual(mcpProposalNotes(kdi, { fields: true }), [], "the fields say it");
  assert.deepEqual(mcpProposalNotes(kdi), ["Asks for KDI_TOKEN, TEAM after adding"], "the phone has no fields");
  const filled = mcpProposalFilled(kdi.server, { KDI_TOKEN: " kdi_abc ", TEAM: "" });
  assert.deepEqual(filled.transport.headers, [
    { name: "Authorization", value: "Bearer kdi_abc", secret: true },
    { name: "X-Team", value: "${env:TEAM}" },
  ]);
  assert.equal(mcpProposalFilled(kdi.server, {}), kdi.server, "nothing typed, nothing changed");
  assert.ok(mcpProposalValueProblem("a${B}"));
  assert.equal(mcpProposalValueProblem("kdi_abc"), null);

  // An argument is never secret: it stays an environment read.
  const stdio = mcpProposalInput({
    ...sentry,
    input: {
      ...sentry.input,
      name: "acme",
      catalog: null,
      sign_in: false,
      server: { transport: { type: "stdio", command: "npx", args: ["acme", "--token", "${ARG}"], env: [{ name: "ACME_KEY", value: "${ACME_KEY}" }] } },
      variables: ["ARG", "ACME_KEY"],
    },
  });
  assert.deepEqual(mcpProposalSecretNames(stdio), ["ACME_KEY"]);
  assert.deepEqual(mcpProposalNotes(stdio, { fields: true }), ["Reads ARG from the environment"]);
});

test("a settled card leaves one quiet line", () => {
  const input = mcpProposalInput(sentry);
  assert.equal(mcpProposalRecord(input, null), null, "still waiting");
  assert.deepEqual(mcpProposalRecord(input, { decision: "allow_once" }), { glyph: "check", parts: [{ text: "Added " }, { text: "Sentry", strong: true }], detail: "mcp.sentry.dev", tone: "done" });
  assert.deepEqual(mcpProposalRecord(input, { decision: "deny" }), { glyph: "cross", parts: [{ text: "Dismissed Sentry" }], tone: "declined" });
  assert.equal(mcpProposalRecord(input, { decision: "deny", reason: "turn ended" }).tone, "ended");
  assert.equal(mcpProposalRecord(input, null, false).tone, "ended", "the turn is over and nobody answered");
});

test("the work log names the gateway tools under any namespacing", () => {
  assert.equal(mcpProposalTool("mcp__kybern__kybern_mcp_propose"), "propose");
  assert.equal(mcpProposalTool("kybern_mcp_found"), "found");
  assert.equal(mcpProposalTool("kybern_mcp_proposal"), null);
  assert.equal(mcpProposalToolLabel("propose", { catalog_id: "sentry", reason: "r" }, false), "Proposing MCP server sentry");
  assert.equal(toolLine({ id: "1", name: "mcp__kybern__kybern_mcp_found", input: {} }).verb, "Listed MCP servers in your agents");
});
