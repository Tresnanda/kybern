// The agent guide quotes catalogSignatures(); Rust cannot import it, so it keeps a generated copy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { currentBlock, generatedBlock } from "../../../scripts/ui-eval/guide-catalog.mjs";

test("the agent guide's Kybern UI catalog is catalogSignatures()", () => {
  assert.equal(currentBlock(), generatedBlock(), "run node scripts/ui-eval/guide-catalog.mjs --write, then bump GUIDE_VERSION");
});
