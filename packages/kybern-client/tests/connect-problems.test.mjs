// The words of Kybern Connect's problems (`docs/design/connect.md`, "RPC").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RpcCallError } from "../src/client.ts";
import { problemOf } from "../src/problem.ts";
import { describeProblem } from "../src/problems.ts";

const show = (problem, context = {}) =>
  describeProblem(new RpcCallError({ code: -32004, message: "connect: x", data: { problem: { subject: "connect", ...problem } } }), { action: "sign in", ...context });

const KINDS = [
  "connect_offline", "file_too_big", "connect_person_limit", "connect_service_limit", "connect_relay_off", "connect_too_many_machines",
  "sign_in_expired", "waiting_for_approval", "machine_key_changed", "connect_removed",
];
/** What nobody should have to read. */
const JARGON = /\b(relay|daemon|service|token|rpc|error|utc|directory|noise|channel|peer|websocket|invalid)\b|_/i;

for (const kind of KINDS) {
  test(`${kind} has a headline, and help without a code in it`, () => {
    const view = show({ kind, detail: `connect: ${kind}` });
    assert.equal(view.kind, kind);
    assert.match(view.title, /^[A-Z].*[^.]$/);
    assert.match(view.body, /^[A-Z].*\.$/);
    assert.ok(view.body.split(/\.\s/).length <= 2, `short: ${view.body}`);
    assert.doesNotMatch(`${view.title} ${view.body}`, JARGON);
    assert.equal(view.detail, `connect: ${kind}`, "the technical text stays behind Show details");
  });
}

test("what stops for a while says that threads are safe and when it starts again", () => {
  for (const kind of ["connect_offline", "connect_person_limit", "connect_service_limit", "connect_relay_off"]) assert.match(show({ kind }).body, /your threads keep running/i);
  const at = "2027-01-03T00:00:00Z";
  const local = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(at));
  for (const kind of ["connect_person_limit", "connect_service_limit"]) {
    const view = show({ kind, action: { id: "retry", label: "Try again", params: { at } } });
    assert.ok(view.body.startsWith(`It starts again at ${local}.`), view.body);
    assert.equal(view.action.id, "retry");
    // Midnight UTC is the same time of day here, whichever day it is.
    assert.equal(show({ kind }).body, view.body);
  }
  assert.match(show({ kind: "connect_removed" }).body, /Your threads are still on it/);
});

test("a computer is named, and a code only when it is one", () => {
  const changed = { kind: "machine_key_changed", action: { id: "connect_settings", label: "Open Settings", params: { name: "Studio" } } };
  assert.equal(show(changed).title, "Studio doesn't have the key Kybern knows it by");
  assert.equal(show(changed).action.id, "connect_settings");
  assert.equal(show({ kind: "connect_removed" }, { machine: "SatyaMas" }).title, "SatyaMas was removed from Kybern Connect");
  const waiting = (code) => show({ kind: "waiting_for_approval", action: { id: "wait", label: "", params: { code } } }).body;
  assert.match(waiting("0427"), /shows 0427\.$/);
  assert.doesNotMatch(waiting("<b>"), /<b>/);
});

test("the daemon words what has no kind of its own", () => {
  const view = show({ kind: "conflict", title: "Too many tries in a short time", hint: "Wait a minute, then try again.", retryable: true });
  assert.deepEqual([view.title, view.body, view.action.id], ["Too many tries in a short time", "Wait a minute, then try again.", "retry"]);
  assert.equal(show({ kind: "signed_out", title: "Sign in to Kybern Connect first" }).action.id, "connect_sign_in");
  const late = show({ kind: "permission", title: "Nobody allowed this computer in time", hint: "Nothing was added.", action: { id: "connect_sign_in", label: "Sign in again" } });
  assert.deepEqual([late.title, late.action], ["Nobody allowed this computer in time", { id: "connect_sign_in", label: "Sign in again" }]);
  assert.equal(show({ kind: "internal" }).title, "Couldn't sign in");
});

test("every kind the daemon knows is known here", () => {
  const rust = readFileSync(new URL("../../../crates/kybern-protocol/src/rpc.rs", import.meta.url), "utf8");
  const body = /pub enum ProblemKind \{([\s\S]*?)\n\}/.exec(rust)[1];
  const kinds = [...body.matchAll(/^ {4}([A-Z]\w+),/gm)].map(([, name]) => name.replace(/(?!^)([A-Z])/g, "_$1").toLowerCase());
  assert.ok(kinds.length > 20);
  for (const kind of kinds) assert.ok(problemOf({ data: { problem: { kind } } }), kind);
});
