import assert from "node:assert/strict"
import test from "node:test"
import { launchHarnesses } from "../lib/launchHarnesses.ts"

const known = new Set(["claude-code", "codex", "cursor", "opencode"])
const has = (kind) => known.has(kind)

test("distinct harnesses keep the order they first appear in", () => {
  assert.deepEqual(launchHarnesses(["cursor", "codex", "claude-code", "codex"], has), ["cursor", "codex"])
})

test("at most two logos, the first two harnesses, with no overflow entry", () => {
  assert.deepEqual(launchHarnesses(["codex", "claude-code", "cursor", "opencode"], has), ["codex", "claude-code"])
})

test("an unknown or unresolved harness is the generic mark, once", () => {
  assert.deepEqual(launchHarnesses([null, undefined, "mystery", "codex"], has), [null, "codex"])
  assert.deepEqual(launchHarnesses([undefined], has), [null])
})

