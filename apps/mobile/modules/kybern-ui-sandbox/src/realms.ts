// Kybern UI on mobile: the shared `UiSandbox` over the native realm module (QuickJS-ng on its own thread).
//
// Pure: the native binding is injected, so the same wrapper runs over the Expo module in the app and over the stdio
// host in tests (`test/sandbox.test.mjs`). The native side enforces the limits (an allocator that refuses past the
// cap, an interrupt at the deadline); this side adds the watchdog for a native thread that stops answering, and the
// realm lifecycle (created on its first run, disposed once, never reused after a crash).

import { UI_SETUP_MS, type UiRealm, type UiRealmLimits, type UiRunErrorKind, type UiRunResult, type UiSandbox } from "../../../../../packages/kybern-client/src/ui/session.ts";

/** A native answer: [status, text]. Status 0 ok, 1 thrown, 2 timeout, 3 memory, 4 crashed. */
export type NativeAnswer = [number, string];

export interface UiRealmNative {
  create(id: number, memoryBytes: number, stackBytes: number, setup: string, budgetMs: number): Promise<NativeAnswer>;
  run(id: number, code: string, budgetMs: number): Promise<NativeAnswer>;
  /** Cancels a run in progress and frees the realm on the native thread. */
  dispose(id: number): void;
  /** [bytes held now, most bytes held at once]. */
  memory(id: number): Promise<[number, number]>;
}

export interface MobileSandbox extends UiSandbox {
  /** Bytes held by each live realm, for measurements. */
  memory(): Promise<{ id: number; used: number; peak: number }[]>;
  readonly realms: number;
}

/**
 * How long past its own deadline a native answer may take before the realm is given up. Runs from every block share
 * one native thread and queue behind each other, so this also covers a queue of runs ahead of this one.
 */
const WATCHDOG_MS = 4_000;
const KINDS: Record<number, UiRunErrorKind> = { 1: "thrown", 2: "timeout", 3: "memory", 4: "crashed" };

function answer(raw: unknown): UiRunResult {
  if (!Array.isArray(raw) || typeof raw[0] !== "number" || typeof raw[1] !== "string") {
    return { ok: false, error: { kind: "crashed", message: "The block runtime gave an answer it should not." } };
  }
  const [status, text] = raw as NativeAnswer;
  if (status === 0) return { ok: true, value: text };
  return { ok: false, error: { kind: KINDS[status] ?? "crashed", message: text.slice(0, 500) } };
}

type Watched<T> = T | { __timeout: true } | { __error: unknown };

/** The promise's value, or a marker when it rejects or takes longer than `ms`. */
function withWatchdog<T>(promise: Promise<T>, ms: number): Promise<Watched<T>> {
  return new Promise<Watched<T>>((resolve) => {
    const timer = setTimeout(() => resolve({ __timeout: true }), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        resolve({ __error: error });
      },
    );
  });
}

export function createRealmSandbox(native: UiRealmNative, options: { watchdogMs?: number } = {}): MobileSandbox {
  const watchdog = options.watchdogMs ?? WATCHDOG_MS;
  let nextId = 1;
  const live = new Set<number>();
  return {
    get realms() {
      return live.size;
    },
    createRealm(limits: UiRealmLimits, setup: string): UiRealm {
      const id = nextId++;
      let created: Promise<UiRunResult> | null = null;
      let disposed = false;
      let dead: UiRunResult | null = null;
      const giveUp = (kind: UiRunErrorKind, message: string): UiRunResult => {
        dead = { ok: false, error: { kind: "crashed", message: "The realm was given up." } };
        native.dispose(id);
        live.delete(id);
        return { ok: false, error: { kind, message } };
      };
      const call = async (promise: Promise<NativeAnswer>, ms: number): Promise<UiRunResult> => {
        const raw = await withWatchdog(promise, ms);
        if (raw && typeof raw === "object" && "__timeout" in raw) return giveUp("timeout", "The run did not stop at its deadline.");
        if (raw && typeof raw === "object" && "__error" in raw) return giveUp("crashed", "The block runtime stopped answering.");
        return answer(raw);
      };
      return {
        async run(code: string): Promise<UiRunResult> {
          if (disposed) return { ok: false, error: { kind: "crashed", message: "The realm is gone." } };
          if (dead) return dead;
          if (!created) {
            live.add(id);
            created = call(native.create(id, limits.memoryBytes, limits.stackBytes, setup, UI_SETUP_MS), UI_SETUP_MS + watchdog).then((result) => {
              if (!result.ok && !dead) {
                // A realm whose runtime did not start is never used again.
                dead = { ok: false, error: { kind: "crashed", message: "The block runtime did not start." } };
                live.delete(id);
              }
              return result;
            });
          }
          await created;
          if (disposed) return { ok: false, error: { kind: "crashed", message: "The realm is gone." } };
          if (dead) return dead;
          const result = await call(native.run(id, code, limits.runMs), limits.runMs + watchdog);
          if (!result.ok && result.error.kind === "crashed" && !dead) {
            // The native side has already let go of a realm it reports crashed.
            dead = result;
            live.delete(id);
          }
          return result;
        },
        dispose(): void {
          if (disposed) return;
          disposed = true;
          live.delete(id);
          if (!created) return;
          // Freed after its creation settles, so a realm still being made is not left behind on the native side.
          void created.then((result) => {
            if (result.ok) native.dispose(id);
          });
        },
      };
    },
    async memory() {
      const ids = [...live];
      const out: { id: number; used: number; peak: number }[] = [];
      for (const id of ids) {
        try {
          const [used, peak] = await native.memory(id);
          out.push({ id, used, peak });
        } catch {
          // A realm freed meanwhile has nothing to report.
        }
      }
      return out;
    },
  };
}

/** The sandbox when the native module is missing (Expo Go, a build from before the module): every block shows its source. */
export function unavailableSandbox(message: string): MobileSandbox {
  return {
    realms: 0,
    createRealm: () => ({
      run: async () => ({ ok: false, error: { kind: "crashed", message } }),
      dispose() {},
    }),
    memory: async () => [],
  };
}
