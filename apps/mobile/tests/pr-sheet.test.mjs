import assert from "node:assert/strict";
import test from "node:test";
import { checkSections, checksFact, commentsFact, mergeConfirmCopy, mergeMethods, prSpokenSummary, rankPrCheckouts, reviewsFact, sheetPrimary } from "../src/features/prSheetModel.ts";

const pr = (over = {}) => ({
  number: 123,
  title: "Fix login",
  state: "OPEN",
  is_draft: false,
  head: "fix/login",
  base: "main",
  url: "https://github.com/acme/app/pull/123",
  review_decision: "APPROVED",
  mergeable: "MERGEABLE",
  ...over,
});
const viewer = (over = {}) => ({
  can_merge: true,
  can_merge_as_admin: false,
  can_update_branch: true,
  can_enable_auto_merge: true,
  can_disable_auto_merge: true,
  can_mark_ready: true,
  merge_methods: ["squash", "merge", "rebase"],
  ...over,
});
const check = (name, conclusion, status = "COMPLETED") => ({ name, status, conclusion, url: `https://ci/${name}` });
const detail = (over = {}, prOver = {}) => ({
  pull_request: pr(prOver),
  merge_state_status: "CLEAN",
  checks: [check("Tests", "SUCCESS")],
  viewer: viewer(),
  ...over,
});

test("a clean pull request offers Merge with the method the assessment picks", () => {
  assert.deepEqual(sheetPrimary(detail()), { kind: "merge", label: "Merge", method: "squash" });
  assert.deepEqual(sheetPrimary(detail({ viewer: viewer({ merge_methods: ["rebase"] }) })), { kind: "merge", label: "Merge", method: "rebase" });
});

test("no Merge when the account can't merge, something blocks it, or it is finished", () => {
  assert.equal(sheetPrimary(detail({ viewer: viewer({ can_merge: false }) })), null);
  assert.equal(sheetPrimary(detail({ checks: [check("Tests", "FAILURE")], merge_state_status: "BLOCKED" })), null);
  assert.equal(sheetPrimary(detail({ checks: [check("Tests", "", "IN_PROGRESS")], merge_state_status: "BLOCKED" })), null);
  assert.equal(sheetPrimary(detail({ merge_state_status: "DIRTY" }, { mergeable: "CONFLICTING" })), null);
  assert.equal(sheetPrimary(detail({}, { state: "MERGED" })), null);
  assert.equal(sheetPrimary(null), null);
});

test("a draft offers Ready for review only when the account may", () => {
  assert.deepEqual(sheetPrimary(detail({}, { is_draft: true })), { kind: "mark_ready", label: "Ready for review" });
  assert.equal(sheetPrimary(detail({ viewer: viewer({ can_mark_ready: false }) }, { is_draft: true })), null);
});

test("the merge confirmation uses the desktop dialog's words", () => {
  assert.deepEqual(mergeConfirmCopy(pr(), "squash"), {
    title: "Merge pull request?",
    message: "Squash merge #123 at the reviewed head into main. The branch stays available.",
    confirm: "Merge pull request",
  });
});

test("failing and running checks stay open; passed and skipped fold under one row", () => {
  const { open, folded, foldLabel } = checkSections({
    checks: [check("Lint", "SUCCESS"), check("Tests", "FAILURE"), check("Build", "", "IN_PROGRESS"), check("Docs", "SKIPPED"), check("Types", "SUCCESS")],
  });
  assert.deepEqual(open.map((g) => g.label), ["Tests", "Build"]);
  assert.deepEqual(folded.map((g) => g.label), ["Lint", "Types", "Docs"]);
  assert.equal(foldLabel, "2 passed · 1 skipped");
});

test("the card speaks its number, title, state, checks and review", () => {
  const summary = { total: 5, passed: 3, failed: 2, pending: 0, skipped: 0 };
  assert.equal(
    prSpokenSummary(123, "Fix login", pr({ checks_summary: summary, review_decision: "REVIEW_REQUIRED" })),
    "Pull request 123, Fix login, open, 2 checks failed, needs review",
  );
  assert.equal(prSpokenSummary(7, "acme/app", null), "Pull request 7, acme/app");
  assert.equal(prSpokenSummary(8, "Done", pr({ state: "MERGED", checks_summary: summary })), "Pull request 8, Done, merged");
});

test("the merge menu lists only the methods the repository allows, in GitHub's order", () => {
  assert.deepEqual(mergeMethods(detail({ viewer: viewer({ merge_methods: ["rebase", "squash"] }) }), "squash"), ["squash", "rebase"]);
  assert.deepEqual(mergeMethods(detail({ viewer: undefined }), "merge"), ["merge"]);
});

test("the facts block words checks, reviews and comments", () => {
  assert.deepEqual(checksFact({ total: 25, passed: 23, failed: 2, pending: 0, skipped: 0 }), { text: "2 failing", tone: "negative", bucket: "failed" });
  assert.equal(checksFact({ total: 23, passed: 23, failed: 0, pending: 0, skipped: 0 }).text, "23 successful");
  assert.equal(checksFact({ total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 }), null);
  const review = (state) => ({ login: state, state });
  assert.equal(reviewsFact(detail({ reviews: [review("APPROVED"), review("APPROVED")] })).text, "2 approved");
  assert.equal(reviewsFact(detail({ reviews: [review("APPROVED"), review("CHANGES_REQUESTED")] })).text, "Changes requested");
  assert.equal(reviewsFact(detail({ reviews: [] }, { review_decision: undefined })).text, "No reviews");
  assert.equal(commentsFact(0), "No comments");
  assert.equal(commentsFact(undefined), null);
});

test("a PR card asks the thread's own machine before the merged row's machine", () => {
  const checkout = (machineId, id, remote, offline = false, kind = null) => ({ machineId, offline, project: { id, name: "app", kind, repo: { remote } } });
  const checkouts = [
    // The merged row takes its id from the machine the phone is at, which is asleep.
    checkout("mac", "p-mac", "github.com/acme/app", true),
    checkout("vps", "p-vps", "git@github.com:acme/app.git"),
    checkout("fedora", "p-other", "github.com/acme/app"),
    checkout("fedora", "p-own", "https://github.com/acme/app"),
    checkout("fedora", "p-group", "github.com/acme/app", false, "group"),
    checkout("fedora", "p-site", "github.com/acme/site"),
  ];
  assert.deepEqual(
    rankPrCheckouts(checkouts, "Acme/App", "fedora", "p-own").map((t) => `${t.machineId}:${t.projectId}`),
    ["fedora:p-own", "fedora:p-other", "vps:p-vps", "mac:p-mac"],
  );
});
