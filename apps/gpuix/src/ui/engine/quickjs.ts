// Kybern UI: block realms on QuickJS (WebAssembly), run in the calling thread.
//
// Each block gets its own QuickJS runtime and context: its own heap with its own memory cap, so one block running
// out of memory cannot take another's state with it. No host function is ever added to a context; the only way in
// is evaluating a string and the only way out is the string the evaluation returns.
//
// QuickJS's memory cap is not a hard bound in this build: typed arrays and the storage of large plain arrays are
// allocated past `setMemoryLimit` (measured: +1.5 GB under a 32 MB cap), and the interrupt is only checked every
// ~10,000 bytecodes, so a loop of slow native calls runs far past its deadline. Typed arrays are switched off here;
// the Worker sandbox bounds the rest by watching the process's memory and time and replacing the worker.

import baseVariant from "@jitl/quickjs-wasmfile-release-sync";
import wasmPath from "@jitl/quickjs-wasmfile-release-sync/wasm" with { type: "file" };
import { DefaultIntrinsics, newQuickJSWASMModuleFromVariant, newVariant, type QuickJSContext, type QuickJSRuntime, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { errorMessage } from "../../../../../packages/kybern-client/src/problem.ts";
import { UI_SETUP_MS, type UiRealmLimits, type UiRunResult } from "../../../../../packages/kybern-client/src/ui/session.ts";

let modulePromise: Promise<QuickJSWASMModule> | null = null;

/** The QuickJS WebAssembly module, loaded once per thread. */
export function loadQuickJs(): Promise<QuickJSWASMModule> {
  modulePromise ??= (async () => {
    const wasmBinary = await Bun.file(wasmPath).arrayBuffer();
    return newQuickJSWASMModuleFromVariant(newVariant(baseVariant, { wasmBinary }));
  })();
  return modulePromise;
}

interface Realm {
  runtime: QuickJSRuntime;
  context: QuickJSContext;
  limits: UiRealmLimits;
}

/** A QuickJS exception (dumped to `{ name, message }`) as a run result; its text is only ever a detail. */
function classify(dumped: unknown): UiRunResult {
  const name = dumped && typeof dumped === "object" && typeof (dumped as { name?: unknown }).name === "string" ? (dumped as { name: string }).name : "Error";
  const message = errorMessage(dumped);
  if (name === "InternalError" && message === "interrupted") return { ok: false, error: { kind: "timeout", message } };
  if (/out of memory/i.test(message)) return { ok: false, error: { kind: "memory", message } };
  return { ok: false, error: { kind: "thrown", message: `${name}: ${message}`.slice(0, 500) } };
}

/** Realms by id on one QuickJS module. */
export class QuickJsRealms {
  private readonly realms = new Map<number, Realm>();
  private readonly module: QuickJSWASMModule;

  constructor(module: QuickJSWASMModule) {
    this.module = module;
  }

  /** A realm with `setup` evaluated in it; a setup that fails leaves no realm (runs report `crashed`). */
  create(id: number, limits: UiRealmLimits, setup: string): UiRunResult {
    const runtime = this.module.newRuntime();
    runtime.setMemoryLimit(limits.memoryBytes);
    runtime.setMaxStackSize(limits.stackBytes);
    // Blocks have no use for binary data, and typed arrays bypass the memory cap.
    const context = runtime.newContext({ intrinsics: { ...DefaultIntrinsics, TypedArrays: false } });
    this.realms.set(id, { runtime, context, limits });
    const result = this.run(id, setup, UI_SETUP_MS);
    if (!result.ok) this.dispose(id);
    return result;
  }

  run(id: number, code: string, budgetMs?: number): UiRunResult {
    const realm = this.realms.get(id);
    if (!realm) return { ok: false, error: { kind: "crashed", message: "The realm is gone." } };
    const { runtime, context } = realm;
    const deadline = performance.now() + (budgetMs ?? realm.limits.runMs);
    runtime.setInterruptHandler(() => performance.now() > deadline);
    try {
      const result = context.evalCode(code, "block.js");
      if (result.error) {
        const dumped = context.dump(result.error);
        result.error.dispose();
        return classify(dumped);
      }
      const value = context.typeof(result.value) === "string" ? context.getString(result.value) : null;
      result.value.dispose();
      // Promise callbacks the block queued run now, under the same deadline; their results are not used.
      runtime.executePendingJobs(64).dispose();
      if (value === null) return { ok: false, error: { kind: "thrown", message: "The run did not return text." } };
      return { ok: true, value };
    } catch (e) {
      // The WebAssembly instance itself failed (an abort): this realm cannot be trusted again.
      this.dispose(id);
      return { ok: false, error: { kind: "crashed", message: errorMessage(e) } };
    } finally {
      if (this.realms.has(id)) runtime.removeInterruptHandler();
    }
  }

  /** Bytes the realm's heap uses (QuickJS's own accounting). */
  memory(id: number): number {
    const realm = this.realms.get(id);
    if (!realm) return 0;
    const match = /memory used\s+\d+\s+(\d+)/.exec(realm.runtime.dumpMemoryUsage());
    return match ? Number(match[1]) : 0;
  }

  dispose(id: number): void {
    const realm = this.realms.get(id);
    if (!realm) return;
    this.realms.delete(id);
    try {
      realm.context.dispose();
      realm.runtime.dispose();
    } catch {
      // A crashed instance may refuse to free; the realm is gone either way.
    }
  }

  get size(): number {
    return this.realms.size;
  }
}
