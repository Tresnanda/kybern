// Kybern UI on GPUIX: the session factory the renderer calls, with GPUIX's compiler and sandbox injected.

import type { UiBlockSession, UiHost } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { createUiBlockSession, type UiBlockSessionOptions, type UiSandbox } from "../../../../../packages/kybern-client/src/ui/session.ts";
import { sucraseCompiler } from "./jsx.ts";
import { createWorkerSandbox, type GpuixSandbox } from "./sandbox.ts";

let shared: GpuixSandbox | null = null;

/**
 * The one sandbox every block in this process shares: a Worker. QuickJS's memory cap is not a hard limit, so agent
 * code never runs on the UI thread: without a Worker every block fails and shows its source.
 */
export function gpuixUiSandbox(): GpuixSandbox {
  if (!shared) {
    try {
      shared = createWorkerSandbox();
    } catch {
      shared = unavailableSandbox();
    }
  }
  return shared;
}

function unavailableSandbox(): GpuixSandbox {
  return {
    warm() {},
    createRealm: () => ({
      run: async () => ({ ok: false, error: { kind: "crashed", message: "The block runtime could not start." } }),
      dispose() {},
    }),
    stats: () => ({ realms: 0, memory: async () => [] }),
    dispose() {},
  };
}

/**
 * Gets the engine ready, once, for a block that is about to show: call it as soon as a reply is known to hold a ```ui fence.
 * It returns at once, and a thread that never shows a block never pays for it.
 */
export function warmUiEngine(): void {
  gpuixUiSandbox().warm();
}

/** A session for one ```ui fence. Dispose it when the row that shows the fence goes away. */
export function createGpuixUiSession(host: UiHost, options: { sandbox?: UiSandbox; onPublish?: UiBlockSessionOptions["onPublish"] } = {}): UiBlockSession {
  // A reply still being written gets here at its opening fence, long before its first element closes.
  if (!options.sandbox) warmUiEngine();
  return createUiBlockSession({ compiler: sucraseCompiler, sandbox: options.sandbox ?? gpuixUiSandbox(), host, ...(options.onPublish ? { onPublish: options.onPublish } : {}) });
}

export { sucraseCompiler } from "./jsx.ts";
export { createInlineSandbox, createWorkerSandbox } from "./sandbox.ts";
