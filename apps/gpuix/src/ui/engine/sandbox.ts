// Kybern UI: the sandbox GPUIX injects into block sessions.
//
// Every block realm lives in one shared Bun Worker (QuickJS on WebAssembly, `sandbox.worker.ts`), so block code
// never runs on the UI thread. Inside the worker each block has its own QuickJS runtime: its own heap, memory cap
// and interrupt deadline (`UI_LIMITS.runMs`). If the worker itself stops answering, it is replaced and every realm
// reports `crashed`; their sessions start fresh realms.

import { UI_SETUP_MS, type UiRealm, type UiRealmLimits, type UiRunResult, type UiSandbox } from "../../../../../packages/kybern-client/src/ui/session.ts";
import { loadQuickJs, QuickJsRealms } from "./quickjs.ts";

/** How long past its own deadline a run may take before the worker is presumed stuck. */
const WATCHDOG_MS = 2_000;
/**
 * How much the process may grow during one run before the worker is replaced. QuickJS's own cap misses some
 * allocations (see quickjs.ts); the worker's heap is part of this process, so its growth shows here.
 */
const RUN_GROWTH_BYTES = 192 * 1024 * 1024;
const MEMORY_POLL_MS = 25;

export interface UiSandboxStats {
  realms: number;
  /** QuickJS heap bytes per live realm. */
  memory: () => Promise<number[]>;
}

export interface GpuixSandbox extends UiSandbox {
  stats(): UiSandboxStats;
  dispose(): void;
}

type Pending = { resolve: (value: unknown) => void; timer?: ReturnType<typeof setTimeout>; poll?: ReturnType<typeof setInterval> };

function rss(): number {
  return process.memoryUsage.rss();
}

/**
 * Where the worker is. From source, beside this file. In a `bun build --compile` app every module's `import.meta.url` is
 * the binary itself, and the worker (an entrypoint of its own) is embedded at its path from the entrypoints' common
 * folder: the package scripts name that path with `define` (`scripts/ui-sandbox-entry.ts`).
 */
const WORKER_URL = process.env.KYBERN_UI_SANDBOX_WORKER || new URL("./sandbox.worker.ts", import.meta.url);

/** All realms in one Worker. */
export function createWorkerSandbox(workerUrl: string | URL = WORKER_URL): GpuixSandbox {
  let worker: Worker | null = null;
  /** The worker has answered once, so QuickJS is loaded. */
  let warm = false;
  let generation = 0;
  let nextId = 1;
  let nextSeq = 1;
  const pending = new Map<number, Pending>();
  const live = new Map<number, number>(); // realm id → generation

  function start(): Worker {
    if (worker) return worker;
    const w = new Worker(workerUrl);
    w.onmessage = (event: MessageEvent) => {
      const msg = event.data as { seq: number; result?: UiRunResult; memory?: number[] };
      warm = true;
      const p = pending.get(msg.seq);
      if (!p) return;
      pending.delete(msg.seq);
      if (p.timer) clearTimeout(p.timer);
      if (p.poll) clearInterval(p.poll);
      p.resolve(msg.result ?? msg.memory);
    };
    w.onerror = () => restart();
    worker = w;
    return w;
  }

  /** Replaces the worker. The run that caused it (if any) gets `culprit`; every other pending run `crashed`. */
  function restart(culprit?: { seq: number; kind: "timeout" | "memory"; message: string }): void {
    worker?.terminate();
    worker = null;
    warm = false;
    generation++;
    live.clear();
    for (const [seq, p] of pending) {
      if (p.timer) clearTimeout(p.timer);
      if (p.poll) clearInterval(p.poll);
      const error = culprit?.seq === seq ? { kind: culprit.kind, message: culprit.message } : { kind: "crashed" as const, message: "The block worker was replaced." };
      p.resolve({ ok: false, error } satisfies UiRunResult);
      pending.delete(seq);
    }
  }

  function request(message: Record<string, unknown>, watchdogMs?: number): Promise<unknown> {
    const w = start();
    const seq = nextSeq++;
    return new Promise((resolve) => {
      const p: Pending = { resolve };
      if (watchdogMs !== undefined) {
        p.timer = setTimeout(() => restart({ seq, kind: "timeout", message: "The run did not stop at its deadline." }), watchdogMs);
        const base = rss();
        p.poll = setInterval(() => {
          if (rss() - base > RUN_GROWTH_BYTES) restart({ seq, kind: "memory", message: "The run grew the process past its bound." });
        }, MEMORY_POLL_MS);
      }
      pending.set(seq, p);
      w.postMessage({ ...message, seq });
    });
  }

  return {
    createRealm(limits: UiRealmLimits, setup: string): UiRealm {
      const id = nextId++;
      let disposed = false;
      let created = -1;
      const ensure = () => {
        if (created === generation && live.has(id)) return true;
        if (created !== -1) return false; // its worker was replaced: this realm is gone
        start().postMessage({ op: "create", id, limits, setup });
        created = generation;
        live.set(id, generation);
        return true;
      };
      return {
        async run(code: string): Promise<UiRunResult> {
          const fresh = created === -1;
          if (disposed || !ensure()) return { ok: false, error: { kind: "crashed", message: "The realm is gone." } };
          // The first run of a fresh worker also loads QuickJS (tens of milliseconds).
          // A first run also waits for QuickJS to load and the realm's setup.
          return (await request({ op: "run", id, code }, limits.runMs + WATCHDOG_MS + (warm ? 0 : 5_000) + (fresh ? UI_SETUP_MS : 0))) as UiRunResult;
        },
        dispose(): void {
          if (disposed) return;
          disposed = true;
          if (live.get(id) === generation && worker) worker.postMessage({ op: "dispose", id });
          live.delete(id);
        },
      };
    },
    stats(): UiSandboxStats {
      return {
        realms: live.size,
        memory: async () => (worker ? ((await request({ op: "memory", ids: [...live.keys()] })) as number[]) : []),
      };
    },
    dispose(): void {
      restart();
    },
  };
}

/**
 * Realms in the calling thread. A run blocks the thread for at most `runMs`; used by tests, measurements and as the
 * fallback when a Worker cannot start.
 */
export function createInlineSandbox(): GpuixSandbox {
  const ready = loadQuickJs().then((module) => new QuickJsRealms(module));
  let realms: QuickJsRealms | null = null;
  void ready.then((r) => (realms = r));
  let nextId = 1;
  const live = new Set<number>();
  return {
    createRealm(limits: UiRealmLimits, setup: string): UiRealm {
      const id = nextId++;
      let created = false;
      let disposed = false;
      return {
        async run(code: string): Promise<UiRunResult> {
          const r = realms ?? (await ready);
          if (disposed) return { ok: false, error: { kind: "crashed", message: "The realm is gone." } };
          if (!created) {
            created = true;
            if (!r.create(id, limits, setup).ok) return { ok: false, error: { kind: "crashed", message: "The block runtime did not start." } };
            live.add(id);
          }
          return r.run(id, code);
        },
        dispose(): void {
          disposed = true;
          live.delete(id);
          realms?.dispose(id);
        },
      };
    },
    stats(): UiSandboxStats {
      return { realms: live.size, memory: async () => [...live].map((id) => realms?.memory(id) ?? 0) };
    },
    dispose(): void {
      for (const id of live) realms?.dispose(id);
      live.clear();
    },
  };
}
