// What the computer refuses for a thread in a sandbox (`REFUSED` in crates/kybern-daemon/src/sandbox/forward.rs) is not
// offered there. `sandbox-refused.json` says for each of those methods who calls it and what keeps a sandbox thread away
// from it. The daemon's tests hold its methods to `REFUSED`; this one holds its callers to the apps.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const root = new URL("../../../", import.meta.url);
const table = JSON.parse(readFileSync(new URL("sandbox-refused.json", import.meta.url), "utf8"));
const APPS = ["apps/gpuix/src", "apps/mobile/app", "apps/mobile/src"];
// Checks, fixtures and scenes don't ship.
const NOT_SHIPPED = /(^|[./-])(test|tests|verify|fixture|fixtures|shots|scenes|seed)[./-]/;

test("every caller of a method that sandbox threads are refused is accounted for", () => {
  const callers = Object.fromEntries(Object.keys(table).map((method) => [method, []]));
  for (const app of APPS) {
    for (const file of readdirSync(new URL(app, root), { recursive: true })) {
      if (!/\.tsx?$/.test(file) || NOT_SHIPPED.test(file)) continue;
      const source = readFileSync(new URL(`${app}/${file}`, root), "utf8");
      const named = new Set(Array.from(source.matchAll(/(["'])([\w.]+)\1/g), (match) => match[2]));
      for (const method of named) if (Object.hasOwn(callers, method)) callers[method].push(`${app}/${file}`);
    }
  }
  for (const [method, found] of Object.entries(callers)) {
    assert.deepEqual(
      found.sort(),
      [...table[method].callers].sort(),
      `${method} is refused for a thread in a sandbox. Hide what calls it there, then name the caller in sandbox-refused.json.`,
    );
  }
});
