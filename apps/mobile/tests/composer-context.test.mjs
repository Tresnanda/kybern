import assert from "node:assert/strict";
import test from "node:test";
import { composerContextParts } from "../src/features/composerContextModel.ts";

const base = { project: "demo", reachable: true, machine: null, canWorktree: true, worktree: false, branch: "", currentBranch: null };
const kinds = (parts) => parts.map((part) => `${part.kind}:${part.text}`);

test("at the defaults the line names the project alone", () => {
  assert.deepEqual(kinds(composerContextParts(base)), ["project:demo"]);
});

test("each part shows only when it isn't the default", () => {
  assert.deepEqual(kinds(composerContextParts({ ...base, machine: "SatyaMas" })), ["project:demo", "machine:SatyaMas"]);
  assert.deepEqual(kinds(composerContextParts({ ...base, worktree: true })), ["project:demo", "workspace:Worktree"]);
  assert.deepEqual(kinds(composerContextParts({ ...base, branch: "feature" })), ["project:demo", "branch:feature"]);
  assert.deepEqual(
    kinds(composerContextParts({ ...base, branch: "main", currentBranch: "main" })),
    ["project:demo"],
    "the current branch is the default",
  );
  assert.deepEqual(
    kinds(composerContextParts({ ...base, worktree: true, canWorktree: false, branch: "feature" })),
    ["project:demo"],
    "a project without git has no workspace or branch",
  );
});

test("without a project or a computer the line leads to choosing one", () => {
  assert.deepEqual(kinds(composerContextParts({ ...base, project: null, machine: "SatyaMas" })), ["project:Choose a project"]);
  assert.deepEqual(kinds(composerContextParts({ ...base, project: null, reachable: false })), ["project:Connect your computer"]);
  assert.equal(composerContextParts({ ...base, project: null }).at(0).set, false);
});
