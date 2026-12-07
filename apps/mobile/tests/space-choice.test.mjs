// All spaces is the default; a remembered space that no longer exists falls back to it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeModuleSource } from "./native-mocks.mjs";
registerHooks({ resolve(specifier, context, next) {
  const source = nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { ALL_SPACES, currentSpaceId } = await import("../src/state/spaces.ts");

const spaces = [{ id: "work", is_default: true }, { id: "home", is_default: false }];

test("All spaces is the default and the fallback for a space that is gone", () => {
  assert.equal(currentSpaceId({ supported: true, spaces, savedId: null }), null, "fresh install");
  assert.equal(currentSpaceId({ supported: true, spaces, savedId: ALL_SPACES }), null);
  assert.equal(currentSpaceId({ supported: true, spaces, savedId: "gone" }), null, "deleted space");
  assert.equal(currentSpaceId({ supported: true, spaces, savedId: "home" }), "home");
  assert.equal(currentSpaceId({ supported: null, spaces: [], savedId: "home" }), "home", "trusted until spaces load");
  assert.equal(currentSpaceId({ supported: false, spaces: [], savedId: "home" }), null, "a daemon without spaces");
});
