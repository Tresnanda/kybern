// Matches each reader event to the run that answered it. The session runs events in order, one at a time, so the first
// event still waiting belongs to the next event run that ends. A block that never answers (it stopped, its realm was
// replaced) lets go after `GIVE_UP_MS`, so a control can always settle.
import type { UiHostAction } from "../../../../packages/kybern-client/src/ui/contract.ts";
import type { UiRealm } from "../../../../packages/kybern-client/src/ui/session.ts";

const GIVE_UP_MS = 600;
type Kind = UiHostAction["kind"];
type Waiting = { acts: Kind[]; done(): void };

/** `call`: how a run that carries a reader event starts its last line. */
export function settling(call: string) {
  const waiting: Waiting[] = [];
  const finish = (entry: Waiting | undefined) => {
    if (!entry) return;
    const at = waiting.indexOf(entry);
    if (at >= 0) waiting.splice(at, 1);
    entry.done();
  };
  return {
    sent(): Promise<readonly Kind[]> {
      return new Promise((resolve) => {
        const timer = setTimeout(() => finish(entry), GIVE_UP_MS);
        const entry: Waiting = {
          acts: [],
          done: () => {
            clearTimeout(timer);
            resolve(entry.acts);
          },
        };
        waiting.push(entry);
      });
    },
    acted(kind: Kind) {
      waiting[0]?.acts.push(kind);
    },
    watch(realm: UiRealm): UiRealm {
      return {
        async run(code) {
          const event = code.slice(code.lastIndexOf("\n") + 1).startsWith(call);
          const result = await realm.run(code);
          if (event) {
            const head = waiting[0];
            // After the session has committed and published what the run returned.
            setTimeout(() => finish(head), 0);
          }
          return result;
        },
        dispose: () => realm.dispose(),
      };
    },
  };
}
