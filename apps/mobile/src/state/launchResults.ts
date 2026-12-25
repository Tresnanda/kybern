// Results of delegate calls whose output arrived omitted (over 2 KB: Codex sends the whole brief back in it). A row needs
// the result to find the agent it started; without it the row says "Working" for good. Fetched once per call, while a
// row that needs it is mounted, and kept for the session.
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { JsonValue } from "./protocol";
import { onEnvironmentReset, rpc, useThreadLive } from "./runtime";
import type { Block } from "./transcript";

type ToolBlock = Extract<Block, { kind: "tool" }>;

let results: ReadonlyMap<string, JsonValue> = new Map();
const loading = new Set<string>();
const listeners = new Set<() => void>();
/** Moves on a reset, so an answer from the computer before it is dropped. */
let generation = 0;

const keyOf = (threadId: string, block: ToolBlock) => `${threadId}:${block.call.id}:${block.seq}`;
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

function load(threadId: string, block: ToolBlock) {
  const key = keyOf(threadId, block);
  if (results.has(key) || loading.has(key)) return;
  loading.add(key);
  const current = generation;
  rpc("threads.tool_output", { thread_id: threadId, tool_call_id: block.call.id, start_seq: block.seq })
    .then(({ output }) => {
      if (current !== generation) return;
      results = new Map(results).set(key, output);
      listeners.forEach((fn) => fn());
    })
    // The row keeps what it knew; it asks again when it mounts or the machine is back.
    .catch(() => {})
    .finally(() => {
      if (current === generation) loading.delete(key);
    });
}

onEnvironmentReset(() => {
  generation++;
  loading.clear();
  results = new Map();
  listeners.forEach((fn) => fn());
});

/** Reads a delegate call's fetched result; asks for the ones among `blocks` that arrived omitted. */
export function useLaunchResults(threadId: string, blocks: readonly Block[]): (block: ToolBlock) => JsonValue | undefined {
  const live = useThreadLive(threadId);
  const held = useSyncExternalStore(subscribe, () => results);
  useEffect(() => {
    if (!live) return;
    for (const block of blocks) if (block.kind === "tool" && block.complete && block.outputOmitted) load(threadId, block);
  }, [live, threadId, blocks]);
  return useCallback((block) => held.get(keyOf(threadId, block)), [held, threadId]);
}
