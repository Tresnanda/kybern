// A sandbox worker with a flaw no limit catches (engine.test.ts): a block that says so hangs the whole thread.

import "./sandbox.worker.ts";
import type { WorkerRequest } from "./sandbox.ts";

declare const self: Worker;

const answer = self.onmessage!;
self.onmessage = (event: MessageEvent) => {
  const msg = event.data as WorkerRequest;
  if (msg.op === "run" && msg.code.includes("hang the worker")) for (;;);
  answer.call(self, event);
};
