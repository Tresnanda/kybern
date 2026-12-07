import assert from "node:assert/strict";
import test from "node:test";
import { initialOf, railAccounts } from "../src/features/modelSheetAccounts.ts";

const BEME = "01a21de2-5969-76d0-b8d6-8d3b872d9371";
const CODEX = "01a21de5-0a18-7c50-b50f-f3a3cdc41bd7";
const account = (kind, instance, name, extra = {}) => ({
  provider: { kind, instance },
  name,
  status: "signed_in",
  is_default: false,
  projects: [],
  managed: instance !== "default",
  can_sign_out: false,
  terminal: instance === "default",
  ...extra,
});

// What fedora answered on 2026-12-07 (`providers.accounts.list`): two Claude accounts, one Codex account plus a
// signed-out CLI login.
const fedora = [
  account("claude-code", "default", "CLI account", { identity: { email: "kembardigitalindonesia@gmail.com" }, key: "claude-code:kembardigitalindonesia@gmail.com" }),
  account("claude-code", BEME, "BeMe Claude", { color: "blue", is_default: true, identity: { email: "admin@bemeapp.ai" }, key: "claude-code:admin@bemeapp.ai" }),
  account("codex", "default", "CLI account", { status: "signed_out" }),
  account("codex", CODEX, "michael.full@kembardigital.com", {
    color: "blue",
    is_default: true,
    identity: { email: "michael.full@kembardigital.com" },
    key: "codex:michael.full@kembardigital.com",
    broker: { machine_id: "vps", machine_name: "kdi-vps", broker_account: "default", state: "borrowing" },
  }),
];

test("two real Claude accounts stay two tiles, each named and lettered for its owner", () => {
  const tiles = railAccounts({ kind: "claude-code", instances: ["default", BEME] }, fedora, { current: "default", ran: true });
  assert.deepEqual(
    tiles.map((t) => [t.instance, t.name, t.initial]),
    [
      [BEME, "BeMe Claude", "B"],
      ["default", "kembardigitalindonesia@gmail.com", "K"],
    ],
  );
});

test("a signed-out CLI login is not a second Codex", () => {
  const tiles = railAccounts({ kind: "codex", instances: ["default", CODEX] }, fedora);
  assert.deepEqual(tiles.map((t) => [t.instance, t.initial]), [[CODEX, "M"]]);
});

test("the current login stays even when it is signed out", () => {
  const tiles = railAccounts({ kind: "codex", instances: ["default", CODEX] }, fedora, { current: "default" });
  assert.equal(tiles.length, 2);
});

test("two logins of one identity on the machine are one tile, the current one", () => {
  const same = [
    account("codex", "default", "CLI account", { identity: { email: "M@x.com" } }),
    account("codex", "work", "Work", { is_default: true, identity: { email: "m@x.com" }, key: "codex:m@x.com" }),
  ];
  assert.deepEqual(railAccounts({ kind: "codex", instances: ["default", "work"] }, same, { current: "default" }).map((t) => t.instance), ["default"]);
  assert.deepEqual(railAccounts({ kind: "codex", instances: ["default", "work"] }, same).map((t) => t.instance), ["work"]);
});

test("accounts of another machine never match this machine's instances", () => {
  const mac = [account("claude-code", "default", "CLI account", { identity: { email: "kembardigitalindonesia@gmail.com" } })];
  const tiles = railAccounts({ kind: "claude-code", instances: ["default", BEME] }, mac);
  assert.deepEqual(tiles.map((t) => t.instance), ["default"]);
});

test("before the machine answers, an agent is one tile on its current login", () => {
  assert.deepEqual(railAccounts({ kind: "codex", instances: ["default", CODEX] }, null, { current: CODEX }).map((t) => t.instance), [CODEX]);
  assert.deepEqual(railAccounts({ kind: "codex", instances: ["default", CODEX] }, null).map((t) => t.instance), ["default"]);
});

test("an agent with nothing signed in is still one tile", () => {
  const tiles = railAccounts({ kind: "codex", instances: ["default"] }, [account("codex", "default", "CLI account", { status: "signed_out" })]);
  assert.deepEqual(tiles.map((t) => t.instance), ["default"]);
});

test("initials skip digits-first ids and punctuation", () => {
  assert.equal(initialOf("beme claude"), "B");
  assert.equal(initialOf("“Work”"), "W");
});
