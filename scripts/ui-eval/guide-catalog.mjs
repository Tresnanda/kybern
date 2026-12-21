#!/usr/bin/env node
// The agent guide's Kybern UI catalog is `catalogSignatures()` from packages/kybern-client/src/ui/catalog.ts, copied
// into crates/kybern-daemon/src/agent_guide.rs (Rust cannot import it). `--write` regenerates the copy; without it
// the script exits 1 when the copy has drifted. packages/kybern-client/tests/ui-guide-catalog.test.mjs runs the check.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { catalogSignatures } from "../../packages/kybern-client/src/ui/catalog.ts";

const guideFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../crates/kybern-daemon/src/agent_guide.rs");
const BLOCK = /\/\/ BEGIN generated[^\n]*\n[\s\S]*?\/\/ END generated\n/;

export function generatedBlock() {
  const text = catalogSignatures();
  if (text.includes('"#')) throw new Error("the catalog text cannot go in a Rust raw string");
  return [
    "// BEGIN generated: catalogSignatures() from packages/kybern-client/src/ui/catalog.ts (scripts/ui-eval/guide-catalog.mjs --write).",
    "// packages/kybern-client/tests/ui-guide-catalog.test.mjs fails when this drifts; regenerate, then bump GUIDE_VERSION.",
    `const KYBERN_UI_CATALOG: &str = r#"${text}`,
    '"#;',
    "// END generated",
    "",
  ].join("\n");
}

/** The generated block as it is in agent_guide.rs, or null when the markers are missing. */
export function currentBlock(source = fs.readFileSync(guideFile, "utf8")) {
  return BLOCK.exec(source.replace(/\r\n/g, "\n"))?.[0] ?? null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = fs.readFileSync(guideFile, "utf8");
  if (!currentBlock(source)) throw new Error(`no "// BEGIN generated" block in ${guideFile}`);
  if (process.argv.includes("--write")) {
    fs.writeFileSync(guideFile, source.replace(BLOCK, generatedBlock()));
    console.log(`wrote the catalog into ${guideFile}; bump GUIDE_VERSION and update the golden file`);
  } else if (currentBlock(source) !== generatedBlock()) {
    console.error("the guide's Kybern UI catalog differs from catalogSignatures(): run scripts/ui-eval/guide-catalog.mjs --write");
    process.exit(1);
  }
}
