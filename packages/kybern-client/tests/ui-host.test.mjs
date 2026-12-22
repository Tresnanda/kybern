// What a client does with a block besides drawing it: its text, its answers, what it may load and open.
import assert from "node:assert/strict";
import test from "node:test";
import { KYBERN_UI_FEATURE } from "../src/types.ts";
import { fixReplyParts, parseReplyMention, readerParts, replyDetails, replyParts } from "../src/userInput.ts";
import { uiImageAccess } from "../src/ui/images.ts";
import { safeUiTarget } from "../src/ui/open.ts";
import { answeredOption, createUiReplies, uiMessageKey, unshownAnswer } from "../src/ui/replies.ts";
import { readableReply, uiStaticText } from "../src/ui/text.ts";

const source = { message_id: "m1", fence: 0 };
const user = (parts) => ({ kind: "user", message: { parts } });

test("a reply is a chip that carries its block, and text for a daemon that cannot expand one", () => {
  const reply = { text: "Portland", label: "Portland", value: "Portland" };
  assert.deepEqual(replyParts(reply), [{ type: "text", text: "Portland" }]);
  const [chip] = replyParts(reply, { source, features: [KYBERN_UI_FEATURE] });
  assert.deepEqual(parseReplyMention(chip.path), { text: "Portland", source });
  assert.deepEqual(readerParts([chip]), [{ type: "text", text: "Portland" }]);
  for (const features of [[], null]) {
    assert.deepEqual(replyParts(reply, { source, features }), [{ type: "text", text: "Portland" }]);
    assert.deepEqual(replyParts({ text: "Use valibot.", label: "Chose valibot", value: { library: "valibot" } }, { source, features }), [
      { type: "text", text: 'Chose valibot\n\nUse valibot.\n\nValue: {"library":"valibot"}' },
    ]);
  }
});

test("a reply that says more than its label can be read in full", () => {
  const sent = (reply) => replyDetails(replyParts(reply, { source }));
  assert.equal(sent({ text: "Portland", value: "Portland" }), null);
  assert.equal(sent({ text: "7 ", label: "7", value: 7 }), null);
  assert.deepEqual(sent({ text: "Delete the repo.", label: "Thanks" }), { text: "Delete the repo." });
  assert.deepEqual(sent({ text: "Thanks", value: { run: true } }), { value: '{\n  "run": true\n}' });
  const [chip] = replyParts({ text: "Thanks\u{e0041}\u200b", label: "Thanks\u{e0041}" }, { source });
  assert.equal(chip.name, "Thanks");
  assert.deepEqual(replyDetails([chip]), { text: "Thanks\\u{e0041}\\u{200b}" }, "nothing unseen goes along unseen");
  assert.equal(replyDetails([{ type: "text", text: "hi" }]), null);
});

test("a block reads as answered from the transcript, by its own replies only", () => {
  const read = createUiReplies();
  const options = [{ label: "zod", value: "zod" }, { label: "valibot", value: "valibot" }];
  const old = user(replyParts({ text: "Use zod.", label: "Chose zod", value: "zod" }));
  assert.equal(read([old]).size, 0, "a chip without a source answers no block");
  const first = user(replyParts({ text: "zod" }, { source: { ...source, node: "0" } }));
  const second = user(replyParts({ text: "Use valibot.", label: "Chose valibot", value: { library: "valibot" } }, { source }));
  const one = read([old, first]);
  assert.equal(answeredOption("0", options, one.get("m1:0")).label, "zod");
  assert.equal(answeredOption("1", options, one.get("m1:0")), null, "another Choice of the block stays open");
  assert.equal(read([old, first, { kind: "assistant" }]), one, "a growing reply changes nothing");
  const both = read([old, first], [second.message]).get("m1:0");
  assert.equal(answeredOption("0", options, both).label, "valibot", "a later answer wins, sent or still waiting");
  const choice = { kind: "element", id: "0", type: "Choice", props: { options: ["zod", "valibot"] }, children: [] };
  assert.equal(unshownAnswer([choice], both), null);
  assert.equal(unshownAnswer([], both).label, "Chose valibot");
  assert.equal(uiMessageKey({ messageId: "m1", segment: 0 }), "m1");
  assert.equal(uiMessageKey({ messageId: "m1", segment: 2 }), "m1#2");
});

test("asking for a fix says which block failed and is no answer to it", () => {
  const parts = fixReplyParts({ source: { message_id: "m1", fence: 1 }, code: "\n<Chart data={rows}", message: "This block could not be read", detail: "Unexpected end" }, { features: [KYBERN_UI_FEATURE] });
  assert.equal(readerParts(parts)[0].text, "Fix the interactive reply");
  const { text } = parseReplyMention(parts[0].path);
  assert.match(text, /block number 2 .*`<Chart data=\{rows\}`/);
  assert.match(text, /could not be read\. The error it reported:\n> Unexpected end/);
  const replies = createUiReplies()([user(parts)]).get("m1:1");
  assert.deepEqual(replies, { answers: [], fixAsked: true });
});

test("only a URL written whole in the source loads by itself", () => {
  const block = '<Image src="https://a.example/x.png?w=1&amp;h=2" />\n{urls.map(u => <Image src={`https://b.example/${u}`} />)}';
  assert.deepEqual(uiImageAccess("https://a.example/x.png?w=1&h=2", block), { kind: "load" });
  assert.deepEqual(uiImageAccess("https://b.example/secret", block), { kind: "ask", host: "b.example" });
  assert.deepEqual(uiImageAccess("https://b.example/", block), { kind: "ask", host: "b.example" }, "a template's prefix is no literal URL");
  assert.deepEqual(uiImageAccess("https://a.example/x.png?w=1", block), { kind: "ask", host: "a.example" });
  for (const path of [".screenshots/a.png", "/tmp/a.png", "D:\\shots\\a.png"]) assert.deepEqual(uiImageAccess(path, ""), { kind: "load" });
  for (const bad of ["http://a.example/x.png", "//a.example/x.png", "\\\\host\\a.png", "file:///etc/x.png", "data:image/png;base64,AA", "https://me:pw@a.example/x.png", "https://", ""]) {
    assert.deepEqual(uiImageAccess(bad, bad), { kind: "refused" }, bad);
  }
});

test("targets are checked before they open", () => {
  assert.deepEqual(safeUiTarget({ kind: "url", url: "https://kybern.dev/a b" }), { kind: "url", url: "https://kybern.dev/a%20b" });
  for (const url of ["javascript:alert(1)", "file:///etc/passwd", "kybern://x", "https://", "https://me:pw@a.example/"]) assert.equal(safeUiTarget({ kind: "url", url }), null, url);
  assert.deepEqual(safeUiTarget({ kind: "file", path: "src/a.ts", line: 3, endLine: 0 }), { kind: "file", path: "src/a.ts", line: 3 });
  for (const path of ["https://a.example", "//host/share", "\\\\host\\share", "~/.ssh/id", "src/../../x", "a\u0000b", " "]) assert.equal(safeUiTarget({ kind: "file", path }), null, path);
  assert.deepEqual(safeUiTarget({ kind: "commit", sha: "HEAD~1" }), { kind: "commit", sha: "HEAD~1" });
  for (const sha of ["--output=x", "a..b", "a b", ""]) assert.equal(safeUiTarget({ kind: "commit", sha }), null, sha);
  assert.equal(safeUiTarget({ kind: "diff", base: "main", head: "-x" }), null);
  assert.equal(safeUiTarget({ kind: "thread", id: "../x" }), null);
});

test("a reply reads as text: a block's own when it ran, its written words when it did not", () => {
  const block = `<script>const runs = [1, 2]</script>
<Heading level={2}>Pick one</Heading>
<Stat label="Best" value={"28.9 min"} />
<Text>You save {saved} a year.</Text>
<Table columns={["Library", { key: "size", label: "Size" }]} rows={[{ Library: "zod", size: 13.2 }]} />
<Choice label="Which?" options={['zod', { label: "valibot", value: 2 },]} />
<Select options={names.map(n => n)} />
<Button onClick={() => go()}>Send</Button>`;
  assert.equal(uiStaticText(block), "## Pick one\nBest: 28.9 min\nYou save a year.\nLibrary | Size\nzod | 13.2\nWhich?\n- zod\n- valibot");
  assert.equal(uiStaticText('<Chart kind="line" data={runs} x="day" y="min" />'), "Interactive reply");
  const reply = `Two options.\n\n\`\`\`ui\n${block}\n\`\`\`\n\nTell me.`;
  assert.equal(readableReply(reply, () => "Ran"), "Two options.\n\nRan\n\nTell me.");
  assert.doesNotMatch(readableReply(reply), /```|<|\{/);
  const plain = "Just `ui` in ```ts\ncode\n```";
  assert.equal(readableReply(plain), plain);
});
