import assert from "node:assert/strict";
import test from "node:test";
import { basename, callInFlight, liveAction, runSummary, screenAction } from "../src/workRun.ts";

let n = 0;
const tool = (name, input, extra = {}) =>
  ({ kind: "tool", id: `b${++n}`, turnId: "t", at: "", seq: n, origin: { kind: "root" }, call: { id: `c${n}`, name, input }, stream: "", output: null, isError: false, complete: true, ...extra });
const thought = (extra = {}) =>
  ({ kind: "assistant", id: `b${++n}`, turnId: "t", at: "", seq: n, origin: { kind: "root" }, messageId: "m", segment: 0, text: "", thinking: "hmm", complete: true, ...extra });

test("a settled run counts by importance, files once each", () => {
  const blocks = [
    tool("Read", { file_path: "/w/a.ts" }),
    tool("Grep", { pattern: "x" }),
    tool("Read", { file_path: "/w/a.ts" }),
    tool("Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b" }),
    tool("Bash", { command: "bun test" }),
    thought(),
  ];
  assert.deepEqual(runSummary(blocks), { label: "Edited 1 file · ran 1 command · read 1 file · searched 1 time", live: null, failed: null });
});

test("two edits and three commands read as the issue's example", () => {
  const blocks = [
    tool("Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b" }),
    tool("Write", { file_path: "/w/b.ts", content: "x" }),
    tool("Bash", { command: "pnpm typecheck" }),
    tool("Bash", { command: "pnpm lint" }),
    tool("Bash", { command: "pnpm test" }),
  ];
  assert.equal(runSummary(blocks).label, "Edited 2 files · ran 3 commands");
});

test("cat with a redirect writes a file: it counts as an edit, not a read", () => {
  const blocks = [tool("Bash", { command: "cat > notes/plan.md <<'EOF'\n# Plan\nEOF" }), tool("Bash", { command: "cat src/lib.rs" })];
  assert.equal(runSummary(blocks).label, "Edited 1 file · read 1 file");
});

test("while live, settled calls are counted and the call in flight is the tail", () => {
  const blocks = [tool("Read", { file_path: "/w/a.ts" }), tool("Read", { file_path: "/w/src/Requests.tsx" }, { complete: false })];
  assert.deepEqual(runSummary(blocks), { label: "Read a.ts", live: "reading Requests.tsx", failed: null });
  assert.equal(runSummary(blocks.slice(1)).live, "Reading Requests.tsx");
  assert.equal(runSummary(blocks.slice(1)).label, "");
});

test("streaming reasoning is the tail; settled reasoning alone reads Thought", () => {
  const think = thought({ complete: false });
  assert.deepEqual(runSummary([tool("Bash", { command: "pnpm typecheck" }), think], think.id), { label: "Ran pnpm typecheck", live: "thinking", failed: null });
  assert.deepEqual(runSummary([think], think.id), { label: "", live: "Thinking", failed: null });
  assert.deepEqual(runSummary([thought()]), { label: "Thought", live: null, failed: null });
  assert.deepEqual(runSummary([tool("Read", { file_path: "a" })], null, true), { label: "Read a", live: "thinking", failed: null });
});

test("failed calls are counted apart", () => {
  assert.deepEqual(runSummary([tool("Read", { file_path: "a" }), tool("Bash", { command: "x" }, { isError: true })]), { label: "Read a", live: null, failed: "1 failed" });
  assert.deepEqual(runSummary([tool("Bash", { command: "x" }, { isError: true }), tool("Bash", { command: "y" }, { isError: true })]), { label: "", live: null, failed: "2 calls failed" });
});

test("background processes are named after the calls", () => {
  const task = { kind: "runtime_task", id: `b${++n}`, turnId: "t", at: "", seq: n, task: { id: "p", kind: "process", status: "running" } };
  assert.equal(runSummary([tool("Bash", { command: "pnpm dev" }), task]).label, "Ran pnpm dev · started 1 background task");
});

test("the live action names the file, command or query", () => {
  assert.equal(liveAction({ id: "x", name: "Edit", input: { file_path: "/w/src/Hero.tsx" } }), "Editing Hero.tsx");
  assert.equal(liveAction({ id: "x", name: "Bash", input: { command: "bun test" } }), "Running bun test");
  assert.equal(liveAction({ id: "x", name: "Grep", input: { pattern: "useFresh" } }), "Searching for useFresh");
});

test("one action reads as itself; counts start at two", () => {
  assert.equal(runSummary([tool("Read", { file_path: "/w/styles/system.css" })]).label, "Read system.css");
  assert.equal(runSummary([tool("Read", { file_path: "/w/a.ts" }), tool("Read", { file_path: "/w/a.ts" })]).label, "Read a.ts");
  assert.equal(runSummary([tool("Read", { file_path: "/w/a.ts" }), tool("Read", { file_path: "/w/b.ts" })]).label, "Read 2 files");
  assert.equal(runSummary([tool("Bash", { command: "bun test" }), tool("Read", { file_path: "/w/a.ts" })]).label, "Ran 1 command · read 1 file");
  assert.equal(runSummary([tool("Grep", { pattern: "useFresh" })]).label, "Searched for useFresh");
  const long = runSummary([tool("Bash", { command: `bun test ${"src/very/long/path/".repeat(6)}` })]).label;
  assert.ok(long.length <= 52);
  assert.ok(long.endsWith("…"));
});

test("a fetch is Fetched, a web search Searched", () => {
  assert.equal(liveAction({ id: "x", name: "WebFetch", input: { url: "https://example.com" } }), "Fetching https://example.com");
  assert.equal(basename("/a/b/c.ts"), "c.ts");
  assert.equal(basename("C:\\a\\b\\"), "b");
});

test("the call in flight is the newest one of the turn that runs", () => {
  const running = { complete: false };
  assert.equal(callInFlight([tool("Read", { file_path: "/w/a.ts" }, running), tool("Bash", { command: "bun test" }, running)]), "Running bun test");
  assert.equal(callInFlight([tool("Read", { file_path: "/w/a.ts" }, running), tool("Bash", { command: "bun test" })]), "Reading a.ts");
  assert.equal(callInFlight([tool("Bash", { command: "bun test" })]), null);
  assert.equal(callInFlight([tool("Bash", { command: "bun test" }, running), { kind: "user" }, thought()]), null);
});

test("what an agent does on a sandbox's screen is said without what it types, and not as the reader's computer", () => {
  const call = (toolName, input, name = `mcp__kybern__kybern_computer_${toolName}`) => ({ id: "1", name, input })
  const act = (...steps) => screenAction(call("act", { window: "w7", steps }))
  assert.equal(act({ set: "@2", value: "hunter2" }, { press: "@3" }, { wait_for: "Saved" }), "Clicking")
  assert.equal(act({ type: "hunter2", into: "@2" }), "Typing")
  assert.equal(act(null, { nonsense: 1 }), "Using the screen")
  assert.equal(screenAction(call("apps", { launch: "http://localhost:3000/" })), "Opening localhost:3000")
  assert.equal(screenAction(call("observe", { window: "w7" })), "Looking at the screen")
  assert.equal(screenAction(call("act", { steps: [{ press: "@3" }] }), true), "Waiting", "a person has the mouse")
  assert.equal(screenAction(call("", { command: "ls" }, "Bash")), liveAction(call("", { command: "ls" }, "Bash")))
  const used = [1, 2].map(() => tool("mcp__kybern__kybern_computer_observe", { window: "w7" }))
  assert.equal(runSummary(used).label, "Used your computer 2 times")
  assert.equal(runSummary(used, null, false, true).label, "Used the sandbox's screen 2 times")
})
