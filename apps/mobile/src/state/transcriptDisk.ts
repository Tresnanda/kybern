// The phone's disk cache of opened transcripts (#248): the shared `TranscriptCache`
// (`packages/kybern-client/src/transcriptCache.ts`) over one expo-sqlite database.
// A thread opened before shows its cached copy on the first frame, then resumes
// from the cached `lastSeq`. Records are per (machine, thread); removing a machine
// wipes its records and forgetting the last machine wipes everything.
//
// The open thread reads its copy synchronously (`readSync`) so the screen's first render
// already has its rows; everything else goes through the cache's async queue.
//
// expo-sqlite is a native module: a build without it (Expo Go older than the app,
// web) keeps no disk cache and every open reads the machine as before.
import { Platform } from "react-native";
import type * as SQLite from "expo-sqlite";
import {
  sqliteTranscriptCacheStore,
  TRANSCRIPT_CACHE_TABLE,
  TranscriptCache,
  type CachedTranscript,
  type SqlDatabase,
  type TranscriptCacheRow,
  type TranscriptCacheStore,
} from "../../../../packages/kybern-client/src/transcriptCache";
import { sqliteModule } from "./sqliteModule";
import type { ThreadState } from "./transcript";

/** Bump whenever `CachedThread` (the saved `ThreadState`) changes shape. */
export const TRANSCRIPT_SCHEMA = 1;
const DATABASE = "kybern-transcripts.db";

/** What is saved of a thread: its state without the transient paging flag. */
export type CachedThread = Omit<ThreadState, "loadingEarlier">;

export function isCachedThread(data: unknown): data is CachedThread {
  const value = data as Partial<CachedThread> | null;
  return (
    !!value &&
    typeof value === "object" &&
    Array.isArray(value.blocks) &&
    Array.isArray(value.pendingApprovals) &&
    Array.isArray(value.tasks) &&
    typeof value.taskActivity === "object" &&
    typeof value.lastSeq === "number" &&
    !!value.thread &&
    typeof value.thread === "object"
  );
}

/** `SqlDatabase` with the synchronous read the first render uses. */
export interface SyncSqlDatabase extends SqlDatabase {
  getSync<R>(sql: string, params: readonly (string | number)[]): R | null | undefined;
  runSync(sql: string, params: readonly (string | number)[]): unknown;
}

/** The phone's store: the shared one plus a synchronous read of one record. */
export type PhoneTranscriptStore = TranscriptCacheStore & {
  readSync?(machineId: string, threadId: string): TranscriptCacheRow | undefined;
};

/** The `SqlDatabase` surface over expo-sqlite, opened on first use (one connection for both APIs). */
export function expoSqlDatabase(name = DATABASE): SyncSqlDatabase {
  let opened: SQLite.SQLiteDatabase | undefined;
  // A build without the native module only loses the cache, it never fails to start.
  const db = () => {
    if (opened) return opened;
    const sqlite = sqliteModule();
    if (!sqlite) throw new Error("SQLite is not available in this build");
    opened = sqlite.openDatabaseSync(name);
    return opened;
  };
  const bind = (params: readonly (string | number)[]) => params as SQLite.SQLiteBindParams;
  return {
    run: async (sql, params) => db().runAsync(sql, bind(params)),
    get: async <R,>(sql: string, params: readonly (string | number)[]) => db().getFirstAsync<R>(sql, bind(params)),
    all: async <R,>(sql: string, params: readonly (string | number)[]) => db().getAllAsync<R>(sql, bind(params)),
    getSync: <R,>(sql: string, params: readonly (string | number)[]) => db().getFirstSync<R>(sql, bind(params)),
    runSync: (sql, params) => db().runSync(sql, bind(params)),
  };
}

type Row = { machine_id: string; thread_id: string; schema: number; last_seq: number; bytes: number; used_at: number; body: string };

/** A store whose table is created once before the first operation. */
function ensured(store: TranscriptCacheStore & { ensure(): unknown }, db?: SyncSqlDatabase): PhoneTranscriptStore {
  let tableSync = false;
  let ready: Promise<unknown> | undefined;
  const ensure = () => (ready ??= Promise.resolve(store.ensure()).catch((error) => {
    ready = undefined;
    throw error;
  }));
  return {
    read: async (machineId, threadId) => (await ensure(), store.read(machineId, threadId)),
    write: async (row) => {
      await ensure();
      await store.write(row);
    },
    touch: async (machineId, threadId, usedAt) => {
      await ensure();
      await store.touch(machineId, threadId, usedAt);
    },
    remove: async (machineId, threadId) => {
      await ensure();
      await store.remove(machineId, threadId);
    },
    removeMachine: async (machineId) => {
      await ensure();
      await store.removeMachine(machineId);
    },
    clear: async () => {
      await ensure();
      await store.clear();
    },
    index: async () => (await ensure(), store.index()),
    readSync: db
      ? (machineId, threadId) => {
          if (!tableSync) {
            db.runSync(TRANSCRIPT_CACHE_TABLE, []);
            tableSync = true;
          }
          const row = db.getSync<Row>(
            "SELECT machine_id, thread_id, schema, last_seq, bytes, used_at, body FROM transcript_cache WHERE machine_id = ? AND thread_id = ?",
            [machineId, threadId],
          );
          if (!row) return undefined;
          return {
            machineId: row.machine_id,
            threadId: row.thread_id,
            schema: Number(row.schema),
            lastSeq: Number(row.last_seq),
            bytes: Number(row.bytes),
            usedAt: Number(row.used_at),
            body: row.body,
          };
        }
      : undefined,
  };
}

/** The app's store: expo-sqlite on a phone, none on web. Tests pass their own to `createTranscriptDisk`. */
export function defaultTranscriptStore(name?: string): PhoneTranscriptStore | undefined {
  if (Platform.OS === "web") return undefined;
  try {
    const db = expoSqlDatabase(name);
    return ensured(sqliteTranscriptCacheStore(db), db);
  } catch {
    return undefined;
  }
}

/**
 * A thread's saved copy read now, on the JavaScript thread, with the cache's own rules (schema, a body that
 * parses and validates). Nothing when the store has no synchronous read, the record is missing or unusable;
 * an unusable one is left for the async read, which deletes it.
 */
export function readSavedSync(store: PhoneTranscriptStore | undefined, machineId: string, threadId: string): CachedTranscript<CachedThread> | undefined {
  if (!store?.readSync) return undefined;
  try {
    const row = store.readSync(machineId, threadId);
    if (!row || row.schema !== TRANSCRIPT_SCHEMA || !Number.isFinite(row.lastSeq)) return undefined;
    const data: unknown = JSON.parse(row.body);
    return isCachedThread(data) ? { lastSeq: row.lastSeq, data } : undefined;
  } catch {
    return undefined;
  }
}

export function createTranscriptDisk(store: TranscriptCacheStore) {
  return new TranscriptCache<CachedThread>(store, {
    schema: TRANSCRIPT_SCHEMA,
    validate: isCachedThread,
    // A missing native module or a full disk only costs the cache; the app reads the machine as before.
    onError: () => {},
  });
}

/** Saved blocks per thread: a fully browsed long thread keeps its newest turns, from a turn's start. */
export const SAVED_BLOCKS = 400;

/** The part of a thread state that is saved: bounded, without the paging flag. */
export function savedThread(state: ThreadState): CachedThread {
  const { loadingEarlier: _, ...rest } = state;
  if (state.blocks.length <= SAVED_BLOCKS) return rest;
  let start = state.blocks.length - SAVED_BLOCKS;
  const turn = state.blocks[start]!.turnId;
  while (start < state.blocks.length && state.blocks[start]!.turnId === turn) start++;
  if (start >= state.blocks.length) start = state.blocks.length - SAVED_BLOCKS;
  const blocks = state.blocks.slice(start);
  // Earlier rows load again from the machine, from the first one kept.
  return { ...rest, blocks, nextBeforeSeq: blocks[0]!.seq };
}
