import assert from "node:assert/strict";
import test from "node:test";

const { projectsBySpace, resolveScope, scopeLabel } = await import("../src/state/scopeModel.ts");

test("a remembered project outside the space falls back to All projects", () => {
  assert.equal(resolveScope("all", []), "all");
  assert.equal(resolveScope("global", []), "global");
  assert.equal(resolveScope("p1", ["p1", "p2"]), "p1");
  assert.equal(resolveScope("p3", ["p1", "p2"]), "all");
  assert.equal(resolveScope("p3", ["p1"], "p3"), "p3", "a linked project stays");
});

test("the filter reads All projects, Global, or the project's name", () => {
  const projects = [{ id: "p1", name: "kybern" }];
  assert.equal(scopeLabel("all", projects), "All projects");
  assert.equal(scopeLabel("global", projects), "Global");
  assert.equal(scopeLabel("p1", projects), "kybern");
  assert.equal(scopeLabel("gone", projects), "Project");
});

test("projects group under their spaces in rail order; projects outside a known space come first, unlabelled", () => {
  const spaces = [{ id: "b", name: "Work", position: 1 }, { id: "a", name: "Personal", position: 0 }];
  const projects = [{ id: "p1", space_id: "b" }, { id: "p2", space_id: "a" }, { id: "p3", space_id: null }, { id: "p4", space_id: "gone" }, { id: "p5", space_id: "b" }];
  assert.deepEqual(projectsBySpace(projects, spaces).map((g) => [g.title, g.projects.map((p) => p.id)]), [
    [undefined, ["p3", "p4"]],
    ["Personal", ["p2"]],
    ["Work", ["p1", "p5"]],
  ]);
  assert.deepEqual(projectsBySpace([], spaces), []);
});
