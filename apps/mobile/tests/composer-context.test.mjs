import assert from "node:assert/strict";
import test from "node:test";
import { composerContextParts } from "../src/features/composerContextModel.ts";

const base = { project: "demo", reachable: true, machine: "SatyaMas", machines: 2, canWorktree: true, worktree: false, branch: "", currentBranch: null };
const kinds = (parts) => parts.map((part) => `${part.kind}:${part.text}${part.branch ? `@${part.branch}` : ""}`);

test("the line names the project, the machine and the workspace", () => {
  assert.deepEqual(kinds(composerContextParts(base)), ["project:demo", "machine:SatyaMas", "workspace:This checkout"]);
  assert.deepEqual(
    kinds(composerContextParts({ ...base, worktree: true })),
    ["project:demo", "machine:SatyaMas", "workspace:New worktree"],
  );
});

test("a worktree names a base branch that isn't the current one", () => {
  assert.deepEqual(kinds(composerContextParts({ ...base, worktree: true, branch: "feature" })).at(-1), "workspace:New worktree@feature");
  assert.deepEqual(
    kinds(composerContextParts({ ...base, worktree: true, branch: "main", currentBranch: "main" })).at(-1),
    "workspace:New worktree",
    "the current branch is the default",
  );
  assert.deepEqual(
    kinds(composerContextParts({ ...base, branch: "feature" })).at(-1),
    "workspace:This checkout",
    "the checkout runs on its own branch",
  );
});

test("a project without git has no workspace part, and an unknown machine is left out", () => {
  assert.deepEqual(kinds(composerContextParts({ ...base, canWorktree: false, worktree: true })), ["project:demo", "machine:SatyaMas"]);
  assert.deepEqual(kinds(composerContextParts({ ...base, machine: null })), ["project:demo", "workspace:This checkout"]);
});

test("one machine needs no choice, so it gets no capsule", () => {
  assert.deepEqual(kinds(composerContextParts({ ...base, machines: 1 })), ["project:demo", "workspace:This checkout"]);
});

test("without a project or a computer the line leads to choosing one", () => {
  assert.deepEqual(kinds(composerContextParts({ ...base, project: null })), ["project:Choose a project"]);
  assert.deepEqual(kinds(composerContextParts({ ...base, project: null, reachable: false })), ["project:Connect your computer"]);
  assert.equal(composerContextParts({ ...base, project: null }).at(0).set, false);
});

test("capsules show short faces so all three fit a phone; the full names stay for menus and the screen reader", async () => {
  const { capsuleMachineName } = await import("../src/features/composerContextModel.ts");
  const parts = composerContextParts({ ...base, machine: "Treshnandas-MacBook-Pro" });
  assert.deepEqual(parts.slice(1).map((p) => [p.text, p.short]), [["Treshnandas-MacBook-Pro", "MacBook"], ["This checkout", "Local"]]);
  assert.equal(composerContextParts({ ...base, worktree: true }).at(-1).short, "Worktree");
  assert.equal(capsuleMachineName("Treshnandas-Macbook"), "Macbook");
  assert.equal(capsuleMachineName("Sam's Mac mini"), "Mac");
  assert.equal(capsuleMachineName("satyamas.tail1.ts.net"), "satyamas");
  assert.equal(capsuleMachineName("fedora"), "fedora");
});
