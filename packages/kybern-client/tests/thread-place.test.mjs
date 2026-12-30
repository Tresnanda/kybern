import assert from "node:assert/strict";
import test from "node:test";
import { placeMachine, placeSentence, placeService, placeWords, threadPlace } from "../src/threadPlace.ts";

const name = (id) => ({ studio: "Studio PC", mac: "MacBook" })[id] ?? id;

test("a sandbox wins over the machine that keeps the thread", () => {
  // Kept by another machine, running at instabox: the service, never the machine.
  const place = threadPlace({ sandbox: { service: "instabox" }, machineId: "studio" }, "mac");
  assert.deepEqual(place, { kind: "sandbox", service: "instabox" });
  assert.equal(placeMachine(place), undefined);
  assert.equal(placeService(place), "instabox");
  assert.equal(placeWords(place, name), "instabox");
  assert.equal(placeSentence(place, name), "Runs in a sandbox at instabox");
  // The same here, and a service this version doesn't know shows its id.
  assert.deepEqual(threadPlace({ sandbox: { service: "boat" } }, "mac"), { kind: "sandbox", service: "boat" });
  assert.equal(placeWords(threadPlace({ sandbox: { service: "acme-cloud" }, machineId: "studio" }, "mac"), name), "acme-cloud");
});

test("an agent that asked for a sandbox is in one before its thread is known", () => {
  const place = threadPlace({ workspace: "sandbox", machineId: "studio" }, "mac");
  assert.deepEqual(place, { kind: "sandbox", service: null });
  assert.equal(placeMachine(place), undefined);
  assert.equal(placeService(place), undefined);
  assert.equal(placeWords(place, name), "Sandbox");
});

test("another machine, then here", () => {
  const there = threadPlace({ machineId: "studio" }, "mac");
  assert.deepEqual(there, { kind: "machine", machineId: "studio" });
  assert.equal(placeMachine(there), "studio");
  assert.equal(placeWords(there, name), "on Studio PC");
  assert.equal(placeSentence(there, name), "Runs on Studio PC");
  // The machine the person is at, by its id or by none, says nothing.
  for (const facts of [{ machineId: "mac" }, {}, { machineId: null, workspace: "worktree" }, null]) {
    const place = threadPlace(facts, "mac");
    assert.deepEqual(place, { kind: "here" });
    assert.equal(placeWords(place, name), null);
    assert.equal(placeSentence(place, name), null);
  }
});
