// Kybern UI: the JSX compiler mobile injects into block sessions (the same one GPUIX uses, `apps/gpuix/src/ui/engine/jsx.ts`).
//
// Sucrase's JSX transform only: it rewrites JSX into calls and leaves every other byte of the script alone. It is plain
// JavaScript, so it runs on Hermes; pieces are small and the session caches them, so a streaming update compiles in
// well under a millisecond. It never runs block code: the output goes to the block's QuickJS realm as text.
import { transform } from "sucrase";
import type { UiCompiler } from "../../../../packages/kybern-client/src/ui/session.ts";

export const sucraseCompiler: UiCompiler = {
  compile(code, { pragma, fragment }) {
    return transform(code, {
      transforms: ["jsx"],
      jsxPragma: pragma,
      jsxFragmentPragma: fragment,
      production: true,
      disableESTransforms: true,
    }).code;
  },
};
