import assert from "node:assert/strict";
import test from "node:test";
import { isPhonesQuestion, phoneCardSubject, phoneSandboxCardInput, phoneSandboxMeta, phoneSandboxTitle } from "../src/phoneCards.ts";
import { onePerQuestion } from "../src/surfacedRequests.ts";

const input = { phone: "android", service: "boat", service_name: "Boat", price_micros_per_hour: 250_000, currency: "USD" };

test("the card for a phone in a sandbox says what starts, who bills it and how much", () => {
  const read = phoneSandboxCardInput({ tool_name: "kybern_phone_sandbox", input });
  assert.equal(phoneSandboxTitle(read), "Start an Android phone in a sandbox?");
  assert.equal(phoneSandboxMeta(read), "Boat bills about $0.25 an hour while it’s awake.");
  assert.equal(phoneSandboxTitle({ phone: "ios" }), "Start an iPhone in a sandbox?");
  assert.equal(phoneSandboxTitle({ phone: "fold" }), "Start a phone in a sandbox?", "a kind that only a newer daemon has");
  const { price_micros_per_hour: _, ...unpriced } = input;
  assert.equal(phoneSandboxMeta(unpriced), "Boat bills you while it’s awake.", "it costs something, whatever the service says");
  assert.equal(phoneSandboxMeta({ ...unpriced, existing: true }), "Waking one costs money at Boat.");
  assert.equal(phoneSandboxCardInput({ tool_name: "kybern_phone_sandbox", input: null }), null);
});

test("several agents that want phones are one question, and only on the same machine", () => {
  const card = (id, at) => ({ id, thread_id: id, tool_name: "kybern_phones_agents", input: {}, created_at: new Date(at).toISOString() });
  const cards = [card("a", 2), card("b", 1), card("c", 3)];
  assert.ok(isPhonesQuestion(cards[0]));
  assert.equal(phoneCardSubject(cards[0]), "phones for agents");
  assert.deepEqual(onePerQuestion(cards, (one) => (one.id === "c" ? "studio" : "here")).map((one) => one.id), ["b", "c"]);
});
