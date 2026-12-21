// Kybern UI on mobile: the session factory the renderer calls, with mobile's compiler and sandbox injected.
// Block code never runs in Hermes: without the native sandbox every block fails closed and shows its source.
import type { UiBlockSession, UiHost } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { createUiBlockSession, type UiSandbox } from "../../../../packages/kybern-client/src/ui/session.ts";
import { mobileUiSandbox } from "../../modules/kybern-ui-sandbox";
import { sucraseCompiler } from "./jsx";

/** A session for one ```ui fence. Dispose it when nothing shows the fence any more. */
export function createMobileUiSession(host: UiHost, options: { sandbox?: UiSandbox } = {}): UiBlockSession {
  return createUiBlockSession({ compiler: sucraseCompiler, sandbox: options.sandbox ?? mobileUiSandbox(), host });
}
