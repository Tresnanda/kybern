// The red-team corpus (`scripts/ui-redteam/`) against this app's engine: every hostile block, on the shipped module.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
// @ts-expect-error plain JavaScript, shared with the mobile core's run
import { CORPUS } from "../../../../../scripts/ui-redteam/corpus.mjs";
// @ts-expect-error plain JavaScript, shared with the mobile core's run
import { startDecoy } from "../../../../../scripts/ui-redteam/decoy.mjs";
// @ts-expect-error plain JavaScript, shared with the mobile core's run
import { createLab } from "../../../../../scripts/ui-redteam/harness.mjs";
import { sucraseCompiler } from "./jsx.ts";
import { createInlineSandbox } from "./sandbox.ts";

// Deadlines count CPU time: a busy machine makes this slower, not wrong.
setDefaultTimeout(60_000);

const sandbox = createInlineSandbox();
const decoy = await startDecoy();
const lab = createLab({ sandbox, compiler: sucraseCompiler, decoy });

for (const hostile of CORPUS) test(`${hostile.group}: ${hostile.name}`, () => lab.run(hostile));

test("no block's instance outlives it", () => {
  lab.dispose();
  expect(sandbox.stats().realms).toBe(0);
});

afterAll(() => {
  sandbox.dispose();
  decoy.close();
});
