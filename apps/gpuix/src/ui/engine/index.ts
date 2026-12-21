// Kybern UI on GPUIX: the session factory the renderer calls, with GPUIX's compiler and sandbox injected.

import type { UiBlockSession, UiHost } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { createUiBlockSession, type UiSandbox } from "../../../../../packages/kybern-client/src/ui/session.ts";
import { sucraseCompiler } from "./jsx.ts";
import { createInlineSandbox, createWorkerSandbox, type GpuixSandbox } from "./sandbox.ts";

let shared: GpuixSandbox | null = null;

/** The one sandbox every block in this process shares: a Worker, or the calling thread if a Worker cannot start. */
export function gpuixUiSandbox(): GpuixSandbox {
  if (!shared) {
    try {
      shared = createWorkerSandbox();
    } catch {
      shared = createInlineSandbox();
    }
  }
  return shared;
}

/** A session for one ```ui fence. Dispose it when the row that shows the fence goes away. */
export function createGpuixUiSession(host: UiHost, options: { sandbox?: UiSandbox } = {}): UiBlockSession {
  return createUiBlockSession({ compiler: sucraseCompiler, sandbox: options.sandbox ?? gpuixUiSandbox(), host });
}

export { sucraseCompiler } from "./jsx.ts";
export { createInlineSandbox, createWorkerSandbox } from "./sandbox.ts";
