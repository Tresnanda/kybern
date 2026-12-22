// The thread rows' preview and pull requests, from the transcripts the phone already holds (`rowPreview.ts`). Filled
// when a transcript arrives (a load, a live event, a disk restore; `runtime.ts` calls `noteRowFacts` from its batched
// notify), stripped once there and kept, so a row only reads a ready entry. Kept on disk beside the list cache, so a
// cold start shows the previews before any transcript loads. A row subscribes to its own thread only: a reply in one
// thread redraws that row. Bounded: the newest `KEPT` threads.
import { useCallback, useSyncExternalStore } from "react";
import type { Block } from "../../../../packages/kybern-client/src/transcript.ts";
import { latestReplyText, linkedPullRequests, stripMarkdownPreview, type RowFacts } from "./rowPreview.ts";
import type { ListCacheStorage } from "./listCache.ts";

const VERSION = 1;
const KEPT = 400;
const WRITE_DELAY_MS = 2000;

type Entry = RowFacts & { machineId?: string; at: number };
type Saved = { v: number; threads: Record<string, Entry> };

/** What each thread's last derivation started from (never the blocks themselves, which may be evicted). */
type Seen = { raw: string | null; length: number };

export class RowFactsStore {
  private entries: Map<string, Entry> | undefined;
  private readonly seen = new Map<string, Seen>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly storage: ListCacheStorage;
  private readonly delayMs: number;
  private readonly now: () => number;
  constructor(storage: ListCacheStorage, delayMs = WRITE_DELAY_MS, now: () => number = Date.now) {
    this.storage = storage;
    this.delayMs = delayMs;
    this.now = now;
  }

  private load(): Map<string, Entry> {
    if (this.entries) return this.entries;
    const entries = new Map<string, Entry>();
    try {
      const text = this.storage.read();
      const saved = text ? (JSON.parse(text) as Saved) : null;
      if (saved?.v === VERSION && saved.threads && typeof saved.threads === "object")
        for (const [id, entry] of Object.entries(saved.threads))
          if (entry && Array.isArray(entry.prs)) entries.set(id, entry);
    } catch {
      // A damaged file starts empty.
    }
    this.entries = entries;
    return entries;
  }

  get(threadId: string): RowFacts | undefined {
    return this.load().get(threadId);
  }

  has(threadId: string): boolean {
    return this.load().has(threadId);
  }

  /**
   * A thread's transcript changed: derive its row facts unless nothing they come from changed. The reply is stripped
   * only when its text changed (an unchanged answer is the same string); pull requests are scanned only when blocks were added. Pull requests seen before stay
   * (an earlier page may not be loaded).
   */
  note(threadId: string, machineId: string | undefined, blocks: readonly Block[]) {
    const last = this.seen.get(threadId);
    // A backward scan to the last finished answer: usually the last few blocks.
    const raw = latestReplyText(blocks);
    const grew = !last || last.length !== blocks.length;
    this.seen.set(threadId, { raw, length: blocks.length });
    const known = this.load().get(threadId);
    if (known && last && raw === last.raw && !grew) return;
    const read = raw && raw !== last?.raw && raw.includes("```ui") ? plainText : null;
    // After a restart the saved words of an interactive reply stay until they are read again.
    const keep = known && (raw === last?.raw || (read && !last));
    const reply = keep ? known.reply : raw ? stripMarkdownPreview(raw) || null : null;
    const prs = grew ? merged(known?.prs, linkedPullRequests(blocks)) : (known?.prs ?? []);
    if (!known || known.reply !== reply || known.prs !== prs) this.set(threadId, { reply, prs, machineId, at: this.now() });
    if (raw && read) void this.nameBlocks(threadId, raw, read);
  }

  /** The row first shows the prose around an interactive block; then the block's own words join it. */
  private async nameBlocks(threadId: string, raw: string, read: (text: string) => Promise<string>) {
    const text = await read(raw).catch(() => null);
    const entry = this.load().get(threadId);
    if (!text || !entry || this.seen.get(threadId)?.raw !== raw) return;
    const reply = stripMarkdownPreview(text) || null;
    if (reply !== entry.reply) this.set(threadId, { ...entry, reply });
  }

  private set(threadId: string, entry: Entry) {
    const entries = this.load();
    entries.delete(threadId);
    entries.set(threadId, entry);
    while (entries.size > KEPT) {
      const oldest = entries.keys().next().value!;
      entries.delete(oldest);
      this.seen.delete(oldest);
    }
    this.schedule();
    this.listeners.get(threadId)?.forEach((fn) => fn());
  }

  subscribe(threadId: string, fn: () => void) {
    let set = this.listeners.get(threadId);
    if (!set) this.listeners.set(threadId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) this.listeners.delete(threadId);
    };
  }

  /** A machine left this phone: its threads' facts go. */
  wipeMachine(machineId: string) {
    const entries = this.load();
    for (const [id, entry] of [...entries])
      if (entry.machineId === machineId) {
        entries.delete(id);
        this.seen.delete(id);
        this.listeners.get(id)?.forEach((fn) => fn());
      }
    this.schedule();
  }

  clear() {
    const ids = [...this.load().keys()];
    this.entries = new Map();
    this.seen.clear();
    for (const id of ids) this.listeners.get(id)?.forEach((fn) => fn());
    this.schedule();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.entries) this.storage.write(JSON.stringify({ v: VERSION, threads: Object.fromEntries(this.entries) } satisfies Saved));
  }

  private schedule() {
    this.timer ??= setTimeout(() => this.flush(), this.delayMs);
  }
}

/** Known pull requests, then the new ones; the same array when nothing was added. */
function merged(known: number[] | undefined, found: number[]): number[] {
  if (!known?.length) return found.length || !known ? found : known;
  const extra = found.filter((n) => !known.includes(n));
  return extra.length ? [...known, ...extra] : known;
}

/** Says a reply's interactive blocks in words (`src/kui/plainText.ts`), set at boot: this module stays free of the sandbox. */
let plainText: ((text: string) => Promise<string>) | null = null;
export function setRowPlainText(read: typeof plainText) {
  plainText = read;
}

let storage: ListCacheStorage = { read: () => null, write: () => {} };
let shared: RowFactsStore | undefined;
/** Where the facts live; `runtime.ts` sets the document-folder file at boot. */
export function setRowFactsStorage(next: ListCacheStorage) {
  storage = next;
  shared = undefined;
}
export function rowFacts(): RowFactsStore {
  return (shared ??= new RowFactsStore(storage));
}

/** One thread's row facts; re-renders only when that thread's change. */
export function useRowFacts(threadId: string): RowFacts | undefined {
  const subscribe = useCallback((fn: () => void) => rowFacts().subscribe(threadId, fn), [threadId]);
  return useSyncExternalStore(subscribe, () => rowFacts().get(threadId));
}
