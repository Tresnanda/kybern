// Where an agent's request is answered from a phone (`src/state/agentRequests.ts`): which thread, under which title, and how the
// phone learns about agents no list carries.
import assert from "node:assert/strict";
import test from "node:test";
import { createAgentThreads, requestPlace } from "../src/state/agentRequests.ts";
import { revealOffset } from "../src/kui/questionModel.ts";

const agent = (id, parent, extra = {}) => ({ id, title: id, parent_thread_id: parent, status: "running", delegation: { role: "worker", status: "running" }, ...extra });
const ask = (thread_id) => ({ id: `ask-${thread_id}`, thread_id, tool_name: "Bash", input: {}, created_at: "2026-12-30T10:00:00Z" });
const settle = () => new Promise(setImmediate);

function phone(threads, listed = {}) {
  const calls = [];
  let changes = 0;
  const away = new Set();
  const book = createAgentThreads({
    known: (id) => listed[id],
    machineOf: () => "fedora",
    fetch: async (id, machine) => {
      calls.push(`${id}@${machine}`);
      if (away.has(id) || !threads[id]) throw new Error("offline");
      return threads[id];
    },
    changed: () => changes++,
  });
  return { book, calls, away, changes: () => changes };
}

test("an agent of an agent leads to the thread the person started, read from the machine that asked", async () => {
  const { book, calls, changes } = phone({ deep: agent("deep", "mid"), mid: agent("mid", "main") }, { main: { id: "main", title: "Fix login" } });
  assert.deepEqual(requestPlace("deep", book.find), { threadId: "deep", title: "Thread" }, "nothing is known yet");
  book.read([ask("deep")]);
  await settle();
  assert.deepEqual(calls, ["deep@fedora", "mid@fedora"]);
  assert.equal(changes(), 2);
  assert.deepEqual(requestPlace("deep", book.find), { threadId: "main", title: "Fix login", agent: { id: "deep", title: "deep" } });
  book.read([ask("deep")]);
  assert.equal(calls.length, 2, "read once");
});

test("a thread's own request keeps its own title and names no agent", () => {
  const { book } = phone({}, { main: { id: "main", title: "Fix login" }, bare: { id: "bare", title: "" } });
  assert.deepEqual(requestPlace("main", book.find), { threadId: "main", title: "Fix login" });
  assert.equal(requestPlace("bare", book.find).title, "Untitled thread");
});

test("an agent that couldn't be read is asked for again when the requests change", async () => {
  const { book, calls, away } = phone({ a: agent("a", "main") }, { main: { id: "main", title: "Fix login" } });
  away.add("a");
  book.read([ask("a")]);
  await settle();
  assert.equal(requestPlace("a", book.find).agent, undefined);
  away.clear();
  book.read([ask("a")]);
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(requestPlace("a", book.find).threadId, "main");
});

test("an answer from the computer the phone left does not reach the next one's agents", async () => {
  const { book } = phone({ a: agent("a", "main") });
  book.read([ask("a")]);
  book.clear();
  await settle();
  assert.equal(book.find("a"), undefined);
});

test("a summoned card scrolls into the free space, and a card already in view stays put", () => {
  const view = { scroll: 1000, height: 800, header: 100, footer: 200 };
  assert.equal(revealOffset({ top: 1150, height: 300 }, view), null, "in view");
  // Free space is 500 high: the card stands in the middle of it.
  assert.equal(revealOffset({ top: 1500, height: 300 }, view), 1500 - 200);
  assert.equal(revealOffset({ top: 1500, height: 900 }, view), 1500 - 112, "a tall one shows its top under the header");
  assert.equal(revealOffset({ top: 50, height: 300 }, view), 0, "never above the beginning");
});
