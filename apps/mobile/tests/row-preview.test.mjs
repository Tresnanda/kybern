import assert from "node:assert/strict";
import test from "node:test";
const { stripMarkdownPreview, pickPreview, prMarkText, prMarkSpoken, rowFactsFromBlocks, hasBranchMark, PREVIEW_MAX, cutText } = await import("../src/state/rowPreview.ts");
const { RowFactsStore, setRowPlainText } = await import("../src/state/rowFacts.ts");

test("stripMarkdownPreview keeps the words and drops the markup", () => {
  assert.equal(stripMarkdownPreview("## Done\n\nRemoving a bot is **now owner-only** on _both_ sides."), "Done Removing a bot is now owner-only on both sides.");
  assert.equal(stripMarkdownPreview("See [the PR](https://github.com/o/r/pull/2214) and ![chart](a.png)."), "See the PR and chart.");
  assert.equal(stripMarkdownPreview("Run `pnpm test` first."), "Run pnpm test first.");
  assert.equal(stripMarkdownPreview("Fixed it:\n```ts\nconst x = 1;\n```\nAll green."), "Fixed it: All green.");
  assert.equal(stripMarkdownPreview("Before\n```sh\nstill open"), "Before", "an unclosed fence at the end is code too");
  assert.equal(stripMarkdownPreview("- one\n- [x] two\n1. three\n> quoted"), "one two three quoted");
  assert.equal(stripMarkdownPreview("| a | b |\n|---|---|\n| 1 | 2 |"), "a b 1 2");
  assert.equal(stripMarkdownPreview("snake_case_name and 2 * 3 ~~old~~ new"), "snake_case_name and 2 3 old new");
  assert.equal(stripMarkdownPreview("Fixes #2214 in synara"), "Fixes #2214 in synara", "an issue number is a word, not a heading");
  assert.equal(stripMarkdownPreview("  lots \n\n of\t space  "), "lots of space");
  for (const out of [stripMarkdownPreview("# H\n**b** `c` [d](e)")]) assert.doesNotMatch(out, /[#*`]|\]\(/);
});

test("stripMarkdownPreview cuts long replies at a word with an ellipsis", () => {
  const long = stripMarkdownPreview("word ".repeat(100));
  assert.ok(long.length <= PREVIEW_MAX, `${long.length}`);
  assert.ok(long.endsWith("word…"));
  assert.equal(cutText("short", 10), "short");
});

const assistant = (id, text, extra = {}) => ({ kind: "assistant", id, turnId: "t", at: "", seq: 1, origin: { kind: "root" }, messageId: id, segment: 0, text, thinking: "", complete: true, ...extra });
const pr = (number, repo = "r") => ({ kind: "pull_request", id: `pr:${repo}${number}`, turnId: "t", at: "", seq: 2, link: { owner: "o", repo, number, url: "", reason: "created" } });

test("a transcript's facts: the last finished root answer, stripped, and its pull requests once each", () => {
  const blocks = [assistant("a", "**First**"), pr(2212), assistant("b", "Second `reply`"), pr(2212), pr(2214), assistant("c", "streaming…", { complete: false }), assistant("d", "helper", { origin: { kind: "agent", task_id: "x" } })];
  assert.deepEqual(rowFactsFromBlocks(blocks), { reply: "Second reply", prs: [2212, 2214] });
  assert.deepEqual(rowFactsFromBlocks([]), { reply: null, prs: [] });
});

test("the preview comes from the daemon, then the phone's transcript, else none", () => {
  const facts = { reply: "From the transcript", prs: [] };
  assert.deepEqual(pickPreview({ latest_reply_preview: "From the daemon" }, facts), { text: "From the daemon", source: "daemon" });
  assert.deepEqual(pickPreview({ latest_reply_preview: null }, facts), { text: "From the transcript", source: "transcript" });
  assert.deepEqual(pickPreview({}, facts), { text: "From the transcript", source: "transcript" }, "an older daemon omits the field");
  assert.deepEqual(pickPreview({ latest_reply_preview: "  " }, facts), { text: "From the transcript", source: "transcript" });
  assert.equal(pickPreview({}, undefined), null);
  assert.equal(pickPreview({}, { reply: null, prs: [2] }), null);
});

test("the pull request mark reads #N for one, N for several, nothing when unknown", () => {
  assert.equal(prMarkText([2212]), "#2212");
  assert.equal(prMarkText([2212, 2214]), "2");
  assert.equal(prMarkText([]), null);
  assert.equal(prMarkText(undefined), null);
  assert.equal(prMarkSpoken([2212]), "Pull request 2212");
  assert.equal(prMarkSpoken([1, 2, 3]), "3 pull requests");
});

test("the branch glyph marks a worktree or a fork", () => {
  assert.equal(hasBranchMark({ worktree: { path: "/w", branch: "b" } }), true);
  assert.equal(hasBranchMark({ origin: { kind: { kind: "fork" } } }), true);
  assert.equal(hasBranchMark({ origin: { kind: { kind: "delegation", task_id: "t" } } }), false);
  assert.equal(hasBranchMark({}), false);
});

function memoryStorage(text = null) {
  const box = { text, writes: 0 };
  return { box, storage: { read: () => box.text, write: (t) => ((box.text = t), box.writes++) } };
}

test("the row facts store derives once per change, keeps pull requests from earlier pages, and survives a restart", () => {
  const { box, storage } = memoryStorage();
  const store = new RowFactsStore(storage, 0);
  let heard = 0;
  store.subscribe("t1", () => heard++);
  const blocks = [assistant("a", "**Hi**"), pr(7)];
  store.note("t1", "m1", blocks);
  assert.deepEqual(store.get("t1"), { reply: "Hi", prs: [7], machineId: "m1", at: store.get("t1").at });
  const first = store.get("t1");
  // A streaming delta that changes nothing the row shows keeps the same entry and tells no one.
  store.note("t1", "m1", [...blocks]);
  store.note("t1", "m1", [...blocks.slice(0, 1), pr(7), assistant("s", "partial", { complete: false })]);
  assert.equal(store.get("t1"), first);
  assert.equal(heard, 1);
  // Only the newest page loaded: the pull request seen before stays.
  store.note("t1", "m1", [assistant("b", "Next"), pr(9)]);
  assert.deepEqual(store.get("t1").prs, [7, 9]);
  assert.equal(store.get("t1").reply, "Next");
  assert.equal(heard, 2);
  store.flush();
  const again = new RowFactsStore(storage, 0);
  assert.equal(again.get("t1").reply, "Next");
  assert.ok(box.writes >= 1);
  again.wipeMachine("m1");
  assert.equal(again.get("t1"), undefined);
});

test("a reply that is an interactive block is previewed by its words, and only while it is still the latest", async () => {
  const store = new RowFactsStore(memoryStorage().storage, 0);
  const waiting = [];
  setRowPlainText((text) => new Promise((resolve) => waiting.push(() => resolve(text.includes("old") ? "Old words" : "4 servings, 480 g flour"))));
  try {
    store.note("t1", undefined, [assistant("a", "```ui\n<Text>old</Text>\n```")]);
    assert.equal(store.get("t1").reply, null);
    store.note("t1", undefined, [assistant("b", "```ui\n<Text>new</Text>\n```")]);
    waiting[1]();
    waiting[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.get("t1").reply, "4 servings, 480 g flour");
  } finally {
    setRowPlainText(null);
  }
});
