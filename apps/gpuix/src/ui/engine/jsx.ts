// Kybern UI: the JSX compiler GPUIX injects into block sessions.
//
// Sucrase's JSX transform only: it rewrites JSX into calls and leaves every other byte of the script alone, which is
// what a block needs (the realm runs modern JavaScript as written). It is plain JavaScript with no native parts, so
// the same compiler runs under Bun and Hermes. Pieces are small and cached by the session, so it costs well under
// a millisecond per streaming update (`bun scripts/ui-engine-measure.ts`).

import { transform } from "sucrase";
import type { UiCompiler } from "../../../../../packages/kybern-client/src/ui/session.ts";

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
