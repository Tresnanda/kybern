import assert from "node:assert/strict";
import test from "node:test";
import {
  groupSandboxAgents, longPullRequestBody, pullRequestCardInput, pullRequestTitle, sandboxAgentsAllows, sandboxAgentsCardInput, sandboxAgentsLine, sandboxAgentsPrice, sandboxAgentsRunning, serverInSandboxes,
} from "../src/sandboxAgents.ts";

const box = (box_id, state = "awake", over = {}) => ({ box_id, service: "boat", state, agents: [], ...over });
const summary = (running, sandboxes, over = {}) => ({ thread_id: "lead", running, sandboxes, ...over });

test("the line counts sandboxes that are on, and is gone with the last agent", () => {
  assert.equal(sandboxAgentsLine(summary(5, [box("a"), box("b")])), "2 sandboxes · 5 agents");
  assert.equal(sandboxAgentsLine(summary(1, [box("a"), box("b", "asleep"), box("c", "gone")])), "1 sandbox · 1 agent");
  assert.equal(sandboxAgentsLine(summary(1, [])), "1 agent starting in a sandbox");
  assert.equal(sandboxAgentsRunning(summary(0, [box("a")])), false);
  assert.equal(sandboxAgentsRunning(null), false);
});

test("a price is only said when the daemon knows it", () => {
  assert.equal(sandboxAgentsPrice({ price_micros_per_hour: 248_000, currency: "USD" }), "about $0.25 an hour");
  assert.equal(sandboxAgentsPrice({}), null);
  assert.equal(sandboxAgentsPrice({ price_micros_per_hour: 0, currency: "USD" }), null);
});

test("agents stand under their sandbox, and one whose sandbox isn't there yet is not lost", () => {
  const agent = (id, parent, started, status = "running") => ({ id, parent_thread_id: parent, created_at: started, status: "running", delegation: { workspace: "sandbox", status, started_at: started } });
  const threads = new Map([
    agent("late", "lead", "2026-10-01T09:05:00Z"),
    agent("early", "lead", "2026-10-01T09:00:00Z"),
    agent("done", "lead", "2026-10-01T08:00:00Z", "completed"),
    agent("nested", "early", "2026-10-01T09:06:00Z"),
    agent("elsewhere", "other", "2026-10-01T09:00:00Z"),
  ].map((thread) => [thread.id, thread]));
  const groups = groupSandboxAgents(summary(3, [box("a", "awake", { label: "heavy", agents: ["late", "done", "early", "unknown"] }), box("b", "awake", { label: "main" }), box("d", "awake", { label: "tests", name: "acme-web-2" }), box("c", "asleep")]), threads);
  assert.deepEqual(groups.map((group) => [group.title, group.agents.map(({ id }) => id)]), [
    ["heavy", ["early", "late"]],
    ["Boat", []],
    ["acme-web-2", []],
    ["Starting a sandbox", ["nested"]],
  ]);
});

test("the permission card says what a yes allows", () => {
  const input = { project_id: "p", project_name: "acme-web", service: "boat", service_name: "Boat", max_sandboxes: 1, max_cpus: 16 };
  assert.equal(sandboxAgentsAllows(sandboxAgentsCardInput({ tool_name: "kybern_sandbox_agents", input })), "Up to 1 sandbox, up to 16 CPUs each, billed by Boat.");
  assert.equal(sandboxAgentsCardInput({ tool_name: "Bash", input }), null);
  assert.equal(sandboxAgentsCardInput({ tool_name: "kybern_sandbox_agents", input: null }), null);
});

test("a pull request card reads what the agent sent, and says when it is a draft", () => {
  const input = { title: "Fix totals", body: "  Rounds once.\n", branch: "kybern/1", base: "main", draft: true };
  const card = pullRequestCardInput({ tool_name: "kybern_pull_request_create", input });
  assert.equal(card.body, "Rounds once.");
  assert.equal(pullRequestTitle(card), "Open this draft pull request?");
  assert.equal(pullRequestCardInput({ tool_name: "kybern_pull_request_create", input: { title: "x" } }), null);
  assert.equal(longPullRequestBody("one\ntwo"), false);
  assert.equal(longPullRequestBody("line\n".repeat(8)), true);
  assert.equal(longPullRequestBody("word ".repeat(100)), true);
});

// The same cases as the daemon's `may_leave`: the switch must show what the daemon does.
test("a server on the internet is offered to sandboxes, one here only by choice", () => {
  const http = (url, over = {}) => serverInSandboxes({ transport: { type: "http", url }, ...over });
  assert.equal(http("https://mcp.linear.app/mcp"), true);
  assert.equal(http("https://8.8.8.8/mcp"), true);
  for (const url of ["http://localhost:3000/mcp", "http://127.0.0.1/mcp", "http://10.0.0.4/mcp", "http://172.20.1.1/mcp", "http://192.168.1.9/mcp", "http://100.90.1.2/mcp", "http://studio/mcp", "http://studio.local/mcp", "https://studio.tail1234.ts.net/mcp", "http://localhost./mcp", "https://mcp.internal/mcp", "http://169.254.169.254/mcp", "http://[::1]/mcp", "not a url"])
    assert.equal(http(url), false, url);
  assert.equal(serverInSandboxes({ transport: { type: "stdio", command: "npx" } }), false);
  assert.equal(serverInSandboxes({ transport: { type: "stdio", command: "npx" }, in_sandboxes: true }), true);
  assert.equal(http("https://mcp.linear.app/mcp", { in_sandboxes: false }), false);
});
