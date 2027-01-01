import assert from "node:assert/strict";
import test from "node:test";
import { mergeProjects } from "../src/machineMerge.ts";
import { logoAsset, logosByProject } from "../src/projectLogos.ts";

const project = (id, root) => ({ id, name: id, path: `/${id}`, kind: "single", repo: { root_commit: root, root_commits: [root] }, repos: [] });

test("a checkout the daemon doesn't list has the logo of the project it is merged into", () => {
  const merged = mergeProjects(new Map([["mac", [project("a", "r1"), project("other", "r2")]], ["old", [project("b", "r1")]]]));
  const logos = logosByProject([{ machine_id: "mac", project_id: "a", asset_id: "light", dark_asset_id: "dark" }], merged);
  assert.deepEqual([...logos.keys()].sort(), ["a", "b"]);
  assert.equal(logoAsset(logos.get("b"), true), "dark");
  assert.equal(logoAsset(logos.get("b"), false), "light");
  assert.equal(logoAsset({ asset_id: "one" }, true), "one");
});
