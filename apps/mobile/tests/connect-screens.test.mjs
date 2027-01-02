// The rules behind the Kybern Connect screens: what stands in Home's place, whose news is shown, and that every problem
// says what to do in plain words.
import assert from "node:assert/strict";
import test from "node:test";
import { ConnectError } from "../../../packages/kybern-client/src/connect/errors.ts";
import { firstScreen } from "../src/features/connect/firstScreenModel.ts";
import { connectNews } from "../src/state/connectStatusModel.ts";
import { connectStepProblem, machineConnectProblem, problemModel, visibleActions } from "../src/state/problems.ts";

const at = { known: true, hasComputer: true, signedIn: true, removed: false, reachable: false, hasCopies: true };

test("Home gives way only when there is nothing it could show", () => {
  assert.equal(firstScreen({ ...at, reachable: true }), "home");
  assert.equal(firstScreen(at), "home", "a computer that is only away keeps its threads on screen");
  assert.equal(firstScreen({ ...at, known: false }), "home", "a launch never flashes the first screen");
  assert.equal(firstScreen({ ...at, known: false, hasComputer: false }), "blank");
  assert.equal(firstScreen({ ...at, hasComputer: false, signedIn: false }), "welcome");
  assert.equal(firstScreen({ ...at, hasComputer: false }), "no_computer");
  assert.equal(firstScreen({ ...at, hasComputer: false, removed: true }), "welcome", "a removed phone isn't told to wait for a computer");
  const waits = machineConnectProblem({ code: "waiting_for_approval", message: "", approvalCode: "0427" }, "Studio");
  assert.equal(firstScreen({ ...at, problem: waits }), "waiting");
  assert.equal(firstScreen({ ...at, problem: waits, reachable: true }), "home", "another computer already works");
  const changed = machineConnectProblem({ code: "key_changed", message: "" }, "Studio");
  assert.equal(firstScreen({ ...at, problem: changed }), "home");
  assert.equal(firstScreen({ ...at, problem: changed, hasCopies: false }), "problem");
});

const status = (more) => ({ state: "online", machines: [], devices: [], waiting: [], require_approval: false, allowed: true, ...more });
const waiting = (code, asked_at = "2027-01-02T10:00:00Z") => ({ device_id: "p2", name: "Pixel 9", os: "android", code, asked_at });
const joined = (id) => ({ kind: "device", id, name: id, at: "2027-01-02T10:00:00Z" });

test("a device that waits at two computers is asked about once, and answered at both", () => {
  const news = connectNews(new Map([["a", status({ waiting: [waiting("0427")] })], ["b", status({ waiting: [waiting("0427")] })]]), "me");
  assert.deepEqual(news.waiting.map((device) => device.machines), [["a", "b"]]);
  // Outside one network each computer has a code of its own, and the phone shows only one of them.
  const apart = connectNews(new Map([["a", status({ waiting: [waiting("0427")] })], ["b", status({ waiting: [waiting("9000")] })]]), "me");
  assert.deepEqual(apart.waiting.map((device) => device.code), ["0427", "9000"]);
});

test("this phone is no news to itself, and a waiting device isn't called signed in yet", () => {
  const news = connectNews(new Map([["a", status({ waiting: [waiting("0427")], joined: [joined("me"), joined("p2"), joined("p3")] })]]), "me");
  assert.deepEqual(news.joined.map((entry) => entry.id), ["p3"]);
});

test("approval reads as on only when no computer lets a new device in", () => {
  const of = (...on) => connectNews(new Map(on.map((require_approval, i) => [`m${i}`, status({ require_approval })]))).requireApproval;
  assert.equal(of(true, true), true);
  assert.equal(of(true, false), false);
  assert.equal(of(), undefined, "nobody answers: no switch");
  assert.equal(connectNews(new Map([["a", status({ state: "signed_out" })]])).requireApproval, undefined);
});

const CODES = ["bad_request", "unauthorized", "not_found", "expired", "used", "id_taken", "too_many_machines", "too_many_devices", "sign_up_off", "relay_off", "person_limit", "service_limit", "rate_limited", "unavailable", "offline", "removed", "key_changed", "file_too_big", "channel_closed"];
const JARGON = /\b(relay|daemon|service|token|rpc|error|utc|directory|channel|peer|websocket|invalid|undefined)\b|_/i;

test("every failure of a sign-in, a scanned code or an account change reads as plain words with a way on", () => {
  for (const step of ["sign_in", "link", "account"])
    for (const code of CODES) {
      const model = connectStepProblem(new ConnectError(code), step, { action: "sign in" });
      const said = `${model.title} | ${model.body}`;
      assert.match(model.title, /^[A-Z].*[^.]$/, said);
      assert.match(model.body, /^[A-Z].*\.$/, said);
      assert.doesNotMatch(said, JARGON, `${step} ${code}`);
      assert.match(model.detail, /^(connect: .*)?$/, "the technical text stays behind Show details");
    }
  const link = (code) => connectStepProblem(new ConnectError(code), "link", { action: "sign in" });
  assert.equal(link("used").title, "This code was already used");
  assert.equal(link("expired").title, "This code has expired");
});

test("a machine's reason is named on the phone with the button this phone has for it", () => {
  const of = (code, more) => machineConnectProblem({ code, message: code, ...more }, "Studio");
  const ids = (model) => visibleActions(model, true).map((action) => action.id);
  assert.equal(of("unreachable"), undefined, "away is Home's own sentence");
  assert.deepEqual(ids(of("key_changed")), ["connect_settings"]);
  assert.match(of("key_changed").title, /^Studio/);
  assert.deepEqual(ids(of("connect_removed")), ["connect_sign_in"]);
  assert.match(of("connect_removed").title, /^This phone/);
  assert.match(of("waiting_for_approval", { approvalCode: "0427" }).body, /0427/);
  const until = Date.UTC(2027, 0, 3);
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(until);
  assert.ok(of("connect_person_limit", { until }).body.includes(time));
  assert.deepEqual(ids(of("connect_service_limit")), ["retry"]);
  // The same failure of a file on its way says what to do with the file.
  assert.match(problemModel(new ConnectError("file_too_big"), { action: "attach that file" }).body, /Wi-Fi/);
});
