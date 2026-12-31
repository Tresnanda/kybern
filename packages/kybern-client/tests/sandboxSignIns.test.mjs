import assert from "node:assert/strict";
import test from "node:test";
import { bringsOthersNote, mayBeSignedInAt, needsSignIn, preferLabels, signInLine } from "../src/sandboxSignIns.ts";

const now = Date.parse("2026-12-29T12:00:00Z");
const boat = { id: "boat", name: "Boat", connected: true, sign_ins_bring_others: true };
const instabox = { id: "instabox", name: "instabox", connected: true };
const both = [boat, instabox];
const on = { setting: true };
const off = { setting: false };
const at = (service, through, service_has) => ({ service, through, ...(service_has == null ? {} : { service_has }) });
const claude = (more = {}) => ({ agent: "claude-code", status: "signed_out", methods: ["browser"], ...more });
const own = { status: "signed_in", source: { kind: "browser" }, expires_at: "2027-12-20T12:00:00Z" };
const line = (signIn, account) => signInLine(signIn, both, account, now);

test("a row names Kybern's own sign-in, and warns before it ends", () => {
  assert.equal(line(claude(own)), "Claude subscription");
  assert.equal(line(claude({ ...own, expires_at: "2027-01-10T12:00:00Z" })), "Claude subscription until January 10");
  assert.equal(line(claude({ ...own, source: { kind: "setup_token" }, expires_at: undefined })), "Claude subscription", "a pasted token has no known end");
  assert.equal(line(claude({ status: "expired" })), "The sign-in has ended");
  assert.equal(line(claude()), null);
  const key = { agent: "pi", status: "signed_in", methods: ["api_key"], source: { kind: "api_key", variable: "GROQ_API_KEY" } };
  assert.equal(line({ ...key, key_variables: ["OPENAI_API_KEY", "GROQ_API_KEY"] }), "Groq API key");
  assert.equal(line({ ...key, key_variables: ["GROQ_API_KEY"] }), "API key");
});

test("Antigravity's row names the Google account, or its API key", () => {
  const google = { agent: "antigravity", status: "signed_in", methods: ["browser", "api_key"], key_variables: ["GEMINI_API_KEY"], source: { kind: "browser", account: "sam@acme.example" } };
  assert.equal(line(google), "sam@acme.example");
  assert.equal(line({ ...google, source: { kind: "browser" } }), "Google account");
  assert.equal(line({ ...google, source: { kind: "browser" }, services: [at("boat", "service", true), at("instabox", "kybern", false)] }), "Signed in at Boat, otherwise your Google account");
  assert.equal(line({ ...google, source: { kind: "api_key", variable: "GEMINI_API_KEY" } }), "API key");
});

test("a row says where a service's own is used, and claims nothing for one that can't tell", () => {
  assert.equal(line(claude({ services: [at("boat", "service", true), at("instabox", "service", true)] })), "Signed in at Boat and instabox");
  assert.equal(line(claude({ ...own, services: [at("boat", "service", true)] })), "Signed in at Boat", "Kybern's isn't used anywhere");
  assert.equal(line(claude({ ...own, services: [at("boat", "service", true), at("instabox", "kybern", false)] })), "Signed in at Boat, otherwise your Claude subscription");
  const codex = { agent: "codex", status: "signed_in", methods: ["account"], source: { kind: "account", account: "default" }, services: [at("boat", "service", true), at("instabox", "kybern")] };
  assert.equal(line(codex, "sam@acme.example"), "Signed in at Boat, otherwise sam@acme.example");
  assert.equal(line(claude({ services: [at("boat", "service", true), at("instabox", "nobody", false)] })), "Signed in at Boat, not at instabox");
  assert.equal(line(claude({ services: [at("boat", "service", true), at("instabox", "nobody")] })), "Signed in at Boat");
  assert.equal(line(claude({ services: [at("instabox", "nobody")] })), null);
  assert.equal(line(claude({ ...own, services: [at("instabox", "kybern")] })), "Claude subscription");
});

test("nobody is asked to sign in twice", () => {
  assert.equal(needsSignIn(claude()), true);
  assert.equal(needsSignIn(claude({ services: [at("boat", "service", true), at("instabox", "nobody")] })), false);
  assert.equal(needsSignIn(claude({ services: [at("boat", "service", true), at("instabox", "nobody", false)] })), true);
  assert.equal(needsSignIn(claude({ ...own, services: [at("instabox", "kybern", false)] })), false);
});

test("the choice is offered only where it changes something", () => {
  assert.equal(preferLabels(claude(own), both, on), null, "no service has one");
  assert.equal(preferLabels(claude({ services: [at("boat", "service", true)] }), both, on), null, "Kybern has none");
  assert.equal(preferLabels(claude({ ...own, services: [at("instabox", "kybern", false)] }), both, on), null);
  assert.equal(preferLabels(claude({ ...own, services: [at("boat", "kybern", true)] }), both, off), null, "the GitHub switch keeps Boat's out");
  assert.equal(preferLabels(claude({ ...own, services: [at("boat", "service", true)] }), both, on).automatic, "Boat, then Kybern");
  assert.equal(preferLabels(claude({ ...own, services: [at("boat", "service", true), at("instabox", "kybern")] }), both, on).automatic, "Boat or instabox, then Kybern");
  assert.ok(preferLabels(claude({ prefer: "kybern", services: [at("boat", "nobody", true)] }), both, on), "there is a way back without one in Kybern");
});

test("what comes along with a service's sign-ins is said where they are used or kept out", () => {
  const there = [claude({ services: [at("boat", "service", true)] })];
  assert.match(bringsOthersNote(both, there, on), /^With Boat’s sign-ins, sandboxes also get the variables and GitHub login/);
  assert.match(bringsOthersNote(both, there, null), /^With Boat/);
  assert.match(bringsOthersNote(both, there, off), /aren’t used while GitHub is off/);
  assert.equal(bringsOthersNote([instabox], there, on), null);
  assert.equal(bringsOthersNote([{ ...boat, connected: false }], there, on), null);
  assert.equal(bringsOthersNote(both, [claude({ prefer: "kybern", services: [at("boat", "kybern", true)] })], on), null);
  assert.equal(bringsOthersNote(both, [claude({ services: [at("boat", "nobody", false)] })], on), null);
});

test("a service that can't tell may have a sign-in, unless the person wants Kybern's", () => {
  assert.deepEqual(mayBeSignedInAt(both, [claude({ services: [at("boat", "nobody", false), at("instabox", "nobody")] })]), ["instabox"]);
  assert.deepEqual(mayBeSignedInAt(both, [claude({ prefer: "kybern", services: [at("instabox", "nobody")] })]), []);
});
