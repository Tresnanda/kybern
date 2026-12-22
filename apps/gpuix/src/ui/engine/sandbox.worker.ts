// Kybern UI: the worker that hosts every block realm, so block code never runs on the UI thread. It starts loading the
// engine at once (`warm`), then answers requests in the order they came (`WorkerRequest` in sandbox.ts).

import { loadQuickJs, QuickJsRealms } from "./quickjs.ts";
import type { WorkerAnswer, WorkerRequest } from "./sandbox.ts";

declare const self: Worker;

const ready = loadQuickJs().then((module) => new QuickJsRealms(module));

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as WorkerRequest;
  const realms = await ready;
  const answer = (value: WorkerAnswer) => self.postMessage(value);
  switch (msg.op) {
    case "run": {
      const made = msg.create ? realms.create(msg.id, msg.create.limits, msg.create.setup) : null;
      const result = made && !made.ok ? { ok: false as const, error: { kind: "crashed" as const, message: "The block runtime did not start." } } : realms.run(msg.id, msg.code);
      answer({ seq: msg.seq, result });
      break;
    }
    case "memory":
      answer({ seq: msg.seq, memory: msg.ids.map((id) => realms.memory(id)) });
      break;
    case "prepare":
      realms.prepare(msg.limits, msg.setup);
      break;
    case "dispose":
      realms.dispose(msg.id);
      break;
  }
};
