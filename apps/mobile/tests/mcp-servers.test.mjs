import assert from "node:assert/strict";
import test from "node:test";
import { mcpPeerRow, mcpSectionTitle, mcpServerRow, mcpServerSummary, mcpSignInLine, mcpStatusLabel } from "../src/state/mcpServers.ts";
import { problemModel, visibleActions } from "../src/state/problems.ts";
import { createTurnRows } from "../src/state/turnRows.ts";

const stdio = (command) => ({ server: { transport: { type: "stdio", command, args: ["-y", "@acme/mcp"] } } });
const http = (url) => ({ server: { transport: { type: "http", url } } });

test("a server reads as its command's name or its address's host", () => {
  assert.equal(mcpServerSummary(stdio("npx")), "npx");
  assert.equal(mcpServerSummary(stdio("/opt/homebrew/bin/uvx")), "uvx");
  assert.equal(mcpServerSummary(stdio("C:\\Tools\\mcp-github.exe")), "mcp-github.exe");
  assert.equal(mcpServerSummary(http("https://mcp.linear.app/sse?x=1")), "mcp.linear.app");
  assert.equal(mcpServerSummary(http("http://user:pw@localhost:3000/mcp")), "localhost:3000");
});

test("each status has the desktop's word, and one a newer daemon adds reads as not checked", () => {
  assert.deepEqual(
    ["connected", "needs_sign_in", "failed", "not_running", "off", "unknown", "paused"].map((status) => mcpStatusLabel(status)),
    ["Connected", "Sign in required", "Couldn’t connect", "Starts when needed", "Off", "Not checked yet", "Not checked yet"],
  );
  assert.equal(mcpStatusLabel("failed", "stdio"), "Couldn’t start");
});

test("a server that needs a sign-in says where, and its sign-in problem is not repeated under it", () => {
  const entry = { name: "linear", ...http("https://mcp.linear.app/mcp"), status: "needs_sign_in", problem: { kind: "mcp_sign_in_required", subject: "linear" } };
  const row = mcpServerRow(entry, "fedora");
  assert.equal(row.value, "Sign in on fedora");
  assert.equal(row.subtitle, "mcp.linear.app");
  assert.equal(row.showsProblem, false);
  const failed = mcpServerRow({ name: "github", ...stdio("npx"), status: "failed", problem: { kind: "mcp_server_failed", subject: "github" } }, "fedora");
  assert.equal(failed.value, "Couldn’t start");
  assert.equal(failed.showsProblem, true);
  assert.equal(mcpServerRow({ name: "fs", ...stdio("npx"), status: "off" }, "fedora").quiet, true);
  assert.equal(mcpSectionTitle("fedora"), "MCP servers on fedora");
  assert.equal(mcpSectionTitle(""), "MCP servers");
});

test("a thread's Sign in card names the computer to sign in on, and a dismissed one has no line", () => {
  assert.deepEqual(mcpSignInLine({ server: "linear", machine_name: "SatyaMas" }, null, "fedora"), { text: "Sign in to linear on SatyaMas", done: false });
  assert.deepEqual(mcpSignInLine({ server: "linear" }, null, "fedora"), { text: "Sign in to linear on fedora", done: false });
  assert.deepEqual(mcpSignInLine({ server: "linear" }, "signed_in", "fedora"), { text: "Signed in to linear", done: true });
  assert.equal(mcpSignInLine({ server: "linear" }, "dismissed", "fedora"), null);
});

test("MCP problems never offer the computer's sign-in or settings as a button on the phone", () => {
  const error = (problem) => Object.assign(new Error("upstream said 401"), { data: { problem } });
  const signIn = problemModel(error({ kind: "mcp_sign_in_required", subject: "linear", retryable: true }), { action: "use linear", machine: "fedora" });
  assert.equal(signIn.kind, "mcp_sign_in_required");
  assert.equal(signIn.title, "Sign in to linear on fedora");
  assert.equal(signIn.body, "Sign in on fedora, then check again.");
  assert.deepEqual(visibleActions(signIn, true), [{ id: "retry", label: "Check again" }]);
  for (const kind of ["mcp_server_failed", "mcp_missing_variable", "mcp_upstream_redirect"]) {
    const model = problemModel(error({ kind, subject: "github" }), { action: "use github", machine: "fedora" });
    assert.equal(model.kind, kind);
    assert.match(model.title, /^github /);
    assert.ok(model.actions.every((action) => action.id === "retry" || action.id === "open_machines"), kind);
    assert.match(model.body, /on fedora/);
  }
});

test("a turn keeps its Sign in card under the answer and drops a dismissed one", () => {
  const base = { turnId: "t", at: "2026-12-10T00:00:00Z", origin: { kind: "root" } };
  const user = { ...base, kind: "user", id: "u", seq: 1, message: { parts: [{ type: "text", text: "Read my issues" }] } };
  const answer = { ...base, kind: "assistant", id: "a", messageId: "m", segment: 0, seq: 4, text: "Sign in first.", thinking: "", complete: true };
  const end = { ...base, kind: "turn_end", id: "e", seq: 5, terminalMessageId: "m", stopReason: "completed", durationMs: 1000, error: null, costUsd: null, usage: {} };
  const card = (id, seq, resolution) => ({ ...base, kind: "mcp_sign_in", id, seq, request: { id, server: "linear" }, resolution });
  const kinds = (blocks) => createTurnRows("thread")(blocks, new Set()).filter((row) => row.kind === "block").map((row) => (row.block.kind === "mcp_sign_in" ? `mcp_sign_in:${row.block.id}` : row.block.kind));
  assert.deepEqual(kinds([user, card("s1", 2, null), card("s2", 3, "dismissed"), answer, end]), ["user", "mcp_sign_in:s1", "assistant", "turn_end"]);
  // While the turn runs the card sits where it came, in order.
  assert.deepEqual(kinds([user, card("s1", 2, null), card("s2", 3, "dismissed"), answer]), ["user", "mcp_sign_in:s1", "assistant"]);
});

test("a server with several accounts lists them, the default first; another computer's says where it runs and where to sign in", () => {
  const accounts = [{ id: "a1", label: "ana@example.test" }, { id: "a2", label: "Work" }];
  const entry = { name: "linear", server: { transport: { type: "http", url: "https://mcp.linear.app/mcp" }, accounts, default_account: "a2" }, status: "connected" };
  assert.equal(mcpServerRow(entry, "fedora").subtitle, "Work, ana@example.test");
  const peer = (patch) => ({ machine_id: "m", machine_name: "Mac", online: true, server: { name: "github", transport: "http", status: "connected", accounts: ["octo"] }, ...patch });
  assert.deepEqual([mcpPeerRow(peer()).subtitle, mcpPeerRow(peer()).value], ["Mac · octo", "Connected"]);
  assert.equal(mcpPeerRow(peer({ server: { name: "github", transport: "http", status: "needs_sign_in" } })).value, "Sign in on Mac");
  assert.deepEqual([mcpPeerRow(peer({ online: false })).value, mcpPeerRow(peer({ online: false })).quiet], ["Offline", true]);
});
