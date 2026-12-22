// What project rows read: one call per reference through the block's thread, on the machine that holds it, kept in one
// small cache so a row scrolled back in, or the next streaming version of the block, draws at once. A read that failed
// is asked again when the machine is back.
import { useEffect, useState } from "react";
import { problemFor, rpc, useThreadLive } from "../../state/runtime";

type Entry<T> = { value?: T; problem?: string };
const cache = new Map<string, Entry<unknown>>();
const inFlight = new Map<string, Promise<Entry<unknown>>>();
const KEPT = 64;

function remember(key: string, entry: Entry<unknown>) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > KEPT) cache.delete(cache.keys().next().value!);
}

export type Read<T> = Entry<T> & { loading: boolean };

/**
 * `key` null reads nothing (the gallery, a missing prop). `action` words a failure ("read the commit"). `again`: draw
 * what is kept at once and still read it anew, for content that keeps changing (a terminal).
 */
export function useProjectRead<T>(key: string | null, threadId: string | null, action: string, read: (call: typeof rpc) => Promise<T>, { again = false, pr = false }: { again?: boolean; pr?: boolean } = {}): Read<T> {
  const [entry, setEntry] = useState<{ key: string; entry: Entry<T> } | null>(() => (key && cache.has(key) ? { key, entry: cache.get(key) as Entry<T> } : null));
  const live = useThreadLive(threadId);
  useEffect(() => {
    if (!key) return;
    const known = cache.get(key) as Entry<T> | undefined;
    if (known) setEntry({ key, entry: known });
    if (known?.value !== undefined && !again) return;
    let mounted = true;
    let work = inFlight.get(key) as Promise<Entry<T>> | undefined;
    if (!work) {
      // A call that throws at once (the machine is offline) is a failed read like any other, never a render error.
      work = Promise.resolve()
        .then(() => read(rpc))
        .then(
          (value): Entry<T> => ({ value }),
          // The thread itself says that its machine is offline: its rows keep what the agent wrote.
          (e): Entry<T> => {
            const problem = problemFor(e, action, { params: { thread_id: threadId }, pr });
            return problem.kind === "offline" ? {} : { problem: problem.title };
          },
        )
        .finally(() => inFlight.delete(key));
      inFlight.set(key, work);
    }
    void work.then((next) => {
      // A refresh that fails keeps what was drawn.
      if (next.problem && cache.get(key)?.value !== undefined) return;
      remember(key, next);
      if (mounted) setEntry({ key, entry: next });
    });
    return () => {
      mounted = false;
    };
  }, [key, live]);
  const current = entry && entry.key === key ? entry.entry : undefined;
  return { ...current, loading: !!key && !current };
}
