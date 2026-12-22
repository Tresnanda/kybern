// The reader's change now, the block's answer when it comes. While a change is on its way (or a finger is down) the
// control shows the reader's value; commits for older values pass by unseen. Once the block has answered the last one,
// the block's value stands, also when it kept its old one.
import { useCallback, useEffect, useRef, useState } from "react";
import type { UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { UI_LIMITS, type UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import type { Acted } from "../engine";
import { useUi } from "./context";
import { handler } from "./props";

/** Calls one of the node's handlers; resolves with what the block asked the host to do. */
export function useSend(node: UiElement, key: string): ((...args: UiJson[]) => Promise<Acted>) & { bound: boolean } {
  const { send, interactive } = useUi();
  const name = handler(node.props, key);
  const call = useCallback((...args: UiJson[]) => (interactive && name ? send(name, args) : Promise.resolve([])), [send, interactive, name]);
  return Object.assign(call, { bound: interactive && !!name });
}

export function useOptimistic<T>(prop: T): { value: T; show: (value: T) => void; until: (answered: Promise<unknown>) => void } {
  const [held, setHeld] = useState<{ value: T } | null>(null);
  const turn = useRef(0);
  const show = useCallback((value: T) => {
    turn.current++;
    setHeld({ value });
  }, []);
  const until = useCallback((answered: Promise<unknown>) => {
    const mine = ++turn.current;
    void answered.then(() => {
      if (turn.current === mine) setHeld(null);
    });
  }, []);
  return { value: held ? held.value : prop, show, until };
}

/** At most one call per `minIntervalMs` while a value moves; the last value always goes, on `flush` at once. */
export function useThrottled(send: (value: number) => Promise<unknown>) {
  const live = useRef(send);
  live.current = send;
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  return useCallback((value: number, flush = false): Promise<unknown> | null => {
    clear();
    const wait = UI_LIMITS.minIntervalMs - (Date.now() - last.current);
    if (flush || wait <= 0) {
      last.current = Date.now();
      return live.current(value);
    }
    timer.current = setTimeout(() => {
      timer.current = null;
      last.current = Date.now();
      void live.current(value);
    }, wait);
    return null;
  }, []);
}
