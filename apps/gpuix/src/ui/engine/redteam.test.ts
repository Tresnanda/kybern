// The red-team corpus (`scripts/ui-redteam/`) against this app's engine: every hostile block, on the shipped module.

import { afterAll, expect, test } from "bun:test";
import { CORPUS } from "../../../../../scripts/ui-redteam/corpus.mjs";
import { startDecoy } from "../../../../../scripts/ui-redteam/decoy.mjs";
import { createLab } from "../../../../../scripts/ui-redteam/harness.mjs";
import { sucraseCompiler } from "./jsx.ts";
import { createInlineSandbox } from "./sandbox.ts";

const sandbox = createInlineSandbox();
const decoy = await startDecoy();
const lab = createLab({ sandbox, compiler: sucraseCompiler, decoy });

for (const hostile of CORPUS) test(`${hostile.group}: ${hostile.name}`, () => lab.run(hostile), 10_000);

test("no block's instance outlives it", () => {
  lab.dispose();
  expect(sandbox.stats().realms).toBe(0);
});

afterAll(() => {
  sandbox.dispose();
  decoy.close();
});
