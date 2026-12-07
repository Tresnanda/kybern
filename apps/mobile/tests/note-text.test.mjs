import assert from "node:assert/strict";
import test from "node:test";
import { bodyWithoutTitle, previewWithoutTitle } from "../src/features/noteText.ts";

test("a first heading that repeats the title shows once", () => {
  assert.equal(bodyWithoutTitle("# Project brief\n\nShip it.", "Project brief"), "Ship it.");
  assert.equal(bodyWithoutTitle("\n## project  BRIEF ##\nShip it.", "Project brief"), "Ship it.");
  assert.equal(bodyWithoutTitle("# Another\nShip it.", "Project brief"), "# Another\nShip it.");
  assert.equal(bodyWithoutTitle("Intro\n# Project brief", "Project brief"), "Intro\n# Project brief", "only the first block");
  assert.equal(previewWithoutTitle("Project brief Ship it this week.", "Project brief"), "Ship it this week.");
  assert.equal(previewWithoutTitle("Project briefing notes", "Project brief"), "Project briefing notes", "whole words only");
  assert.equal(previewWithoutTitle("Project brief", "Project brief"), "");
});
