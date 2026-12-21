// Kybern UI: the worker that hosts every block realm, so block code never runs on the UI thread.
// Messages: create {id, limits, setup}, run {id, seq, code} → {seq, result}, dispose {id}, memory {seq} → {seq, memory}.

import { loadQuickJs, QuickJsRealms } from "./quickjs.ts";

declare const self: Worker;

const ready = loadQuickJs().then((module) => new QuickJsRealms(module));

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as { op: string; id?: number; seq?: number; code?: string; limits?: never; setup?: string };
  const realms = await ready;
  switch (msg.op) {
    case "create":
      realms.create(msg.id!, msg.limits!, msg.setup!);
      break;
    case "run":
      self.postMessage({ seq: msg.seq, result: realms.run(msg.id!, msg.code!) });
      break;
    case "dispose":
      realms.dispose(msg.id!);
      break;
    case "memory": {
      const ids = (msg as unknown as { ids: number[] }).ids;
      self.postMessage({ seq: msg.seq, memory: ids.map((id) => realms.memory(id)) });
      break;
    }
  }
};
