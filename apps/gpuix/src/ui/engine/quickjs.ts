// Kybern UI: block realms on our own QuickJS-ng build (WebAssembly, `wasm/`), run in the calling thread.
//
// Each block gets its own WebAssembly instance: its own linear memory, engine and heap, so nothing a block does to its
// engine can touch another block's, and dropping the instance frees everything it held. The only way in is evaluating
// a string and the only way out is the string the evaluation returns; the module's only imports are a clock and the
// time zone.
//
// Limits, from the inside out:
// - the phone's counting allocator refuses anything past `memoryBytes` (QuickJS throws "out of memory");
// - QuickJS's interrupt stops bytecode at the deadline, and the module's fuel traps native loops soon after it. The
//   deadline counts this thread's CPU time, so a busy machine makes a block slow, never wrong;
// - the module's own memory maximum (48 MB) bounds the instance whatever the engine does;
// - `TOTAL_BYTES` bounds all the instances of a thread together: past it the largest is dropped.

import { MAX_RESULT_CHARS, UI_SETUP_MS, type UiRealmLimits, type UiRunErrorKind, type UiRunResult } from "../../../../../packages/kybern-client/src/ui/session.ts";
import wasmPath from "./wasm/kui_sandbox.wasm" with { type: "file" };

/** The most linear memory every block of a thread may hold together. */
export const TOTAL_BYTES = 192 * 1024 * 1024;

interface Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  start(memoryBytes: number, stackBytes: number): number;
  buffer(len: number): number;
  eval(code: number, len: number, budgetMs: number): number;
  out(): number;
  out_len(): number;
  used(): number;
  peak(): number;
}

/** The id of the realm made ahead (blocks count from 1). */
const SPARE = 0;
/** An instance this large asks for a collection when it is dropped. */
const LARGE_BYTES = 8 * 1024 * 1024;

const KINDS: Record<number, UiRunErrorKind> = { 1: "thrown", 2: "timeout", 3: "memory", 4: "crashed" };
/** Milliseconds this thread has worked. */
const cpuNow: () => number = process.threadCpuUsage
  ? () => {
      const { user, system } = process.threadCpuUsage();
      return (user + system) / 1000;
    }
  : () => performance.now();

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Everything the module can call. */
const IMPORTS = {
  kui: {
    now: cpuNow,
    date: () => Date.now(),
    zone: (seconds: number) => -new Date(seconds * 1000).getTimezoneOffset() || 0,
  },
};

let modulePromise: Promise<WebAssembly.Module> | null = null;

/** The compiled engine, loaded once per thread. */
export function loadQuickJs(): Promise<WebAssembly.Module> {
  modulePromise ??= Bun.file(wasmPath)
    .arrayBuffer()
    .then((bytes) => WebAssembly.compile(bytes));
  return modulePromise;
}

function failure(kind: UiRunErrorKind, message: string): UiRunResult {
  return { ok: false, error: { kind, message: message.slice(0, 500) } };
}

class Realm {
  private readonly exports: Exports;
  private readonly runMs: number;

  constructor(module: WebAssembly.Module, limits: UiRealmLimits) {
    this.exports = new WebAssembly.Instance(module, IMPORTS).exports as unknown as Exports;
    this.runMs = limits.runMs;
    this.exports._initialize();
    if (!this.exports.start(limits.memoryBytes, limits.stackBytes)) throw new Error("The block's engine did not start.");
  }

  get memory(): WebAssembly.Memory {
    return this.exports.memory;
  }

  get bytes(): number {
    return this.memory.buffer.byteLength;
  }

  /** Bytes the realm's heap holds now, by its allocator's count. */
  get used(): number {
    return this.exports.used();
  }

  get peak(): number {
    return this.exports.peak();
  }

  /** Whether a run that began at `started` had used up its budget. */
  overran(started: number, budgetMs = this.runMs): boolean {
    return cpuNow() - started >= budgetMs;
  }

  /** Throws when the instance trapped: it must not be used again. */
  run(code: string, budgetMs = this.runMs): UiRunResult {
    const e = this.exports;
    const bytes = encoder.encode(code);
    const at = e.buffer(bytes.length);
    if (at === 0) return failure("memory", "out of memory");
    new Uint8Array(e.memory.buffer, at, bytes.length).set(bytes);
    const status = e.eval(at, bytes.length, budgetMs);
    // The session refuses this much: do not carry it to the UI thread first.
    if (e.out_len() > 3 * MAX_RESULT_CHARS) return failure("memory", "The block produced more output than a block may show.");
    const text = decoder.decode(new Uint8Array(e.memory.buffer, e.out(), e.out_len()));
    return status === 0 ? { ok: true, value: text } : failure(KINDS[status] ?? "crashed", text);
  }
}

/** Realms by id in one thread. */
export class QuickJsRealms {
  private readonly realms = new Map<number, Realm>();
  private readonly module: WebAssembly.Module;
  private readonly totalBytes: number;
  private spare: { limits: UiRealmLimits; setup: string } | null = null;

  constructor(module: WebAssembly.Module, totalBytes = TOTAL_BYTES) {
    this.module = module;
    this.totalBytes = totalBytes;
  }

  has(id: number): boolean {
    return this.realms.has(id);
  }

  /** Makes the first block's realm before it asks: with a cold engine that takes longer than everything after it. */
  prepare(limits: UiRealmLimits, setup: string): void {
    this.create(SPARE, limits, setup);
    this.spare = this.realms.has(SPARE) ? { limits, setup } : null;
  }

  private adopt(id: number, limits: UiRealmLimits, setup: string): boolean {
    const { spare } = this;
    if (!spare || spare.setup !== setup || spare.limits.memoryBytes !== limits.memoryBytes || spare.limits.stackBytes !== limits.stackBytes || spare.limits.runMs !== limits.runMs) return false;
    this.realms.set(id, this.realms.get(SPARE)!);
    this.realms.delete(SPARE);
    this.spare = null;
    return true;
  }

  /** A realm with `setup` evaluated in it; a setup that fails leaves no realm (runs report `crashed`). */
  create(id: number, limits: UiRealmLimits, setup: string): UiRunResult {
    if (id !== SPARE && this.adopt(id, limits, setup)) return { ok: true, value: "ready" };
    try {
      this.realms.set(id, new Realm(this.module, limits));
    } catch (e) {
      return failure("crashed", (e as Error).message);
    }
    const result = this.run(id, setup, UI_SETUP_MS);
    if (!result.ok) this.dispose(id);
    return result;
  }

  run(id: number, code: string, budgetMs?: number): UiRunResult {
    const realm = this.realms.get(id);
    if (!realm) return failure("crashed", "The realm is gone.");
    const started = cpuNow();
    try {
      const result = realm.run(code, budgetMs);
      return this.overTotal(id) ?? result;
    } catch (e) {
      // The instance trapped, and whatever it was doing is half done: drop it.
      this.dispose(id);
      const message = (e as Error).message;
      if (e instanceof RangeError || /stack/i.test(message)) return failure("thrown", "RangeError: the block's code nests too deeply");
      return realm.overran(started, budgetMs) ? failure("timeout", "interrupted") : failure("crashed", message);
    }
  }

  /** Past the thread's total the largest realm goes: the result of this run when that is the one that just ran. */
  private overTotal(id: number): UiRunResult | null {
    let total = 0;
    let largest = id;
    for (const [other, realm] of this.realms) {
      total += realm.bytes;
      if (realm.bytes > (this.realms.get(largest)?.bytes ?? 0)) largest = other;
    }
    if (total <= this.totalBytes) return null;
    this.dispose(largest);
    return largest === id ? failure("memory", "The blocks on screen used too much memory together.") : null;
  }

  /** Bytes the realm's heap holds (the allocator's own count). */
  memory(id: number): number {
    return this.realms.get(id)?.used ?? 0;
  }

  /** The most the realm's heap has held at once. */
  peak(id: number): number {
    return this.realms.get(id)?.peak ?? 0;
  }

  /** The realm's linear memory, for the test that it is let go. */
  memoryObject(id: number): object | undefined {
    return this.realms.get(id)?.memory;
  }

  dispose(id: number): void {
    const realm = this.realms.get(id);
    if (!realm) return;
    this.realms.delete(id);
    // The instance's memory goes with the next collection. The collector does not see its size, so a large one asks.
    if (realm.bytes > LARGE_BYTES) Bun.gc(false);
  }

  get size(): number {
    return this.realms.size;
  }
}
