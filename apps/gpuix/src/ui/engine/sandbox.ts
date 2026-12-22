// Kybern UI: the sandbox GPUIX injects into block sessions.
//
// Every block realm lives in one shared Bun Worker (`sandbox.worker.ts`), so block code never runs on the UI thread.
// Inside the worker each block is a WebAssembly instance of its own with hard limits (`quickjs.ts`): a block that hits
// one fails alone. The watchdog here is the last resort, for a worker that stops answering all the same: it replaces the
// worker, the run that hung reports `timeout`, and every other realm reports `crashed`. Their sessions then build new
// realms and give them the state they had (`session.ts`), so no other block on screen goes blank.

import { UI_SETUP_MS, usualRealm, type UiRealm, type UiRealmLimits, type UiRunResult, type UiSandbox } from "../../../../../packages/kybern-client/src/ui/session.ts";
import { loadQuickJs, QuickJsRealms } from "./quickjs.ts";

/**
 * How long past its own deadline the run at the head of the queue may take before the worker is presumed stuck. The deadline
 * counts CPU time and this counts the clock on the wall, so it leaves room for a machine that hardly runs the worker.
 */
const WATCHDOG_MS = 8_000;
/** What the first answer of a fresh worker may take on top: it starts and compiles the engine first. */
const COLD_MS = 5_000;

export interface UiSandboxStats {
  realms: number;
  /** Heap bytes per live realm. */
  memory: () => Promise<number[]>;
}

export interface GpuixSandbox extends UiSandbox {
  /** Starts the worker and has it prepare a realm, so the first block waits for neither. */
  warm(): void;
  stats(): UiSandboxStats;
  dispose(): void;
}

/** What the worker is asked. It answers `run` and `memory` in order, one at a time. */
export type WorkerRequest =
  | { op: "run"; seq: number; id: number; code: string; create?: { limits: UiRealmLimits; setup: string } }
  | { op: "memory"; seq: number; ids: number[] }
  | { op: "prepare"; limits: UiRealmLimits; setup: string }
  | { op: "dispose"; id: number };
export type WorkerAnswer = { seq: number; result: UiRunResult } | { seq: number; memory: number[] };

interface Pending {
  seq: number;
  /** How long the worker may take once it reaches this request. */
  budgetMs: number;
  resolve(answer: WorkerAnswer | null): void;
}

export interface WorkerSandboxOptions {
  workerUrl?: string | URL;
  watchdogMs?: number;
}

const GONE: UiRunResult = { ok: false, error: { kind: "crashed", message: "The realm is gone." } };

/**
 * Where the worker is. From source, beside this file. In a `bun build --compile` app every module's `import.meta.url` is
 * the binary itself, and the worker (an entrypoint of its own) is embedded at its path from the entrypoints' common
 * folder: the package scripts name that path with `define` (`scripts/ui-sandbox-entry.ts`).
 */
const WORKER_URL = process.env.KYBERN_UI_SANDBOX_WORKER || new URL("./sandbox.worker.ts", import.meta.url);

/** All realms in one Worker. */
export function createWorkerSandbox({ workerUrl = WORKER_URL, watchdogMs = WATCHDOG_MS }: WorkerSandboxOptions = {}): GpuixSandbox {
  let worker: Worker | null = null;
  /** The worker has answered once, so the engine is loaded. */
  let answered = false;
  /** Counts workers: a realm belongs to the one it was created in. */
  let generation = 0;
  let nextId = 1;
  let nextSeq = 1;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const queue: Pending[] = [];
  const live = new Set<number>();

  function start(): Worker {
    if (worker) return worker;
    const w = new Worker(workerUrl);
    w.onmessage = (event: MessageEvent) => {
      if (w !== worker) return;
      const answer = event.data as WorkerAnswer;
      if (queue[0]?.seq !== answer.seq) return;
      answered = true;
      const done = queue.shift()!;
      watch();
      done.resolve(answer);
    };
    w.onerror = () => w === worker && replace();
    worker = w;
    return w;
  }

  /** Times the request at the head of the queue: the ones behind it wait for their own turn. */
  function watch(): void {
    clearTimeout(watchdog);
    const head = queue[0];
    if (!head) return;
    watchdog = setTimeout(() => replace({ ok: false, error: { kind: "timeout", message: "The run did not stop at its deadline." } }), head.budgetMs + watchdogMs + (answered ? 0 : COLD_MS));
  }

  /** Drops the worker with every realm in it. The request it was on gets `culprit`; the others find their realm gone. */
  function replace(culprit: UiRunResult = GONE): void {
    clearTimeout(watchdog);
    worker?.terminate();
    worker = null;
    answered = false;
    generation++;
    live.clear();
    const [head, ...rest] = queue.splice(0);
    head?.resolve({ seq: head.seq, result: culprit });
    for (const p of rest) p.resolve({ seq: p.seq, result: GONE });
  }

  function request(message: Extract<WorkerRequest, { seq: number }>, budgetMs: number): Promise<WorkerAnswer | null> {
    const w = start();
    return new Promise((resolve) => {
      queue.push({ seq: message.seq, budgetMs, resolve });
      if (queue.length === 1) watch();
      w.postMessage(message);
    });
  }

  return {
    warm(): void {
      if (!worker) start().postMessage({ op: "prepare", ...usualRealm() } satisfies WorkerRequest);
    },
    createRealm(limits: UiRealmLimits, setup: string): UiRealm {
      const id = nextId++;
      let disposed = false;
      let home: number | null = null; // the generation it was created in
      return {
        async run(code: string): Promise<UiRunResult> {
          if (disposed || (home !== null && home !== generation)) return GONE;
          const create = home === null ? { create: { limits, setup } } : {};
          home = generation;
          live.add(id);
          const answer = await request({ op: "run", seq: nextSeq++, id, code, ...create }, limits.runMs + (create.create ? UI_SETUP_MS : 0));
          return answer && "result" in answer ? answer.result : GONE;
        },
        dispose(): void {
          if (disposed) return;
          disposed = true;
          live.delete(id);
          if (home === generation) worker?.postMessage({ op: "dispose", id } satisfies WorkerRequest);
        },
      };
    },
    stats(): UiSandboxStats {
      return {
        realms: live.size,
        memory: async () => {
          if (!worker) return [];
          const answer = await request({ op: "memory", seq: nextSeq++, ids: [...live] }, 0);
          return answer && "memory" in answer ? answer.memory : [];
        },
      };
    },
    dispose: () => replace(),
  };
}

/** Realms in the calling thread, which a run blocks for up to its deadline: tests and measurements only. */
export function createInlineSandbox(options: { totalBytes?: number } = {}): GpuixSandbox & { realms(): Promise<QuickJsRealms> } {
  const ready = loadQuickJs().then((module) => new QuickJsRealms(module, options.totalBytes));
  let nextId = 1;
  const live = new Set<number>();
  return {
    warm() {},
    realms: () => ready,
    createRealm(limits: UiRealmLimits, setup: string): UiRealm {
      const id = nextId++;
      let created = false;
      let disposed = false;
      return {
        async run(code: string): Promise<UiRunResult> {
          const realms = await ready;
          if (disposed) return GONE;
          if (!created) {
            created = true;
            live.add(id);
            const made = realms.create(id, limits, setup);
            if (!made.ok) return { ok: false, error: { kind: "crashed", message: "The block runtime did not start." } };
          }
          return realms.run(id, code);
        },
        dispose(): void {
          disposed = true;
          live.delete(id);
          void ready.then((realms) => realms.dispose(id));
        },
      };
    },
    stats(): UiSandboxStats {
      return { realms: live.size, memory: async () => ready.then((realms) => [...live].map((id) => realms.memory(id))) };
    },
    dispose(): void {
      void ready.then((realms) => [...live].forEach((id) => realms.dispose(id))).then(() => live.clear());
    },
  };
}
