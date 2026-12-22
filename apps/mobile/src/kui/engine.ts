// Kybern UI on mobile: the session factory the renderer calls, with mobile's compiler and sandbox injected.
// Block code never runs in Hermes: without the native sandbox every block fails closed and shows its source.
//
// A control on the phone moves before the block's code has run, so it has to know when the block has answered: `send`
// dispatches a reader event and resolves once its run has been committed, with the host actions it asked for. That is
// how a slider learns that the block kept its old value (a clamp publishes nothing when nothing changed), how a Copy
// button knows it copied, and how a Choice knows it sent a reply.
import type { UiBlockSession, UiHost, UiHostAction, UiJson } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { UI_REALM } from "../../../../packages/kybern-client/src/ui/realm.ts";
import { createUiBlockSession, type UiSandbox } from "../../../../packages/kybern-client/src/ui/session.ts";
import { mobileUiSandbox } from "../../modules/kybern-ui-sandbox";
import { sucraseCompiler } from "./jsx";
import { settling } from "./settle";

export type Acted = readonly UiHostAction["kind"][];

export interface MobileUiSession extends UiBlockSession {
  /** `dispatch`, resolved once the block has answered (or after a moment when it cannot). */
  send(handler: string, args: UiJson[]): Promise<Acted>;
  /** What the reader did that the block does not own (an open tab, the step, a chosen row), by node id: it survives
   *  the row leaving the list and coming back. */
  kept: Map<string, unknown>;
  /** Whether the block's latest reply got away: a Choice whose answer could not be sent is not chosen. */
  replied(): Promise<boolean>;
}

type MobileUiHost = Omit<UiHost, "act"> & { act(action: UiHostAction): Promise<boolean> | void };

/** A session for one ```ui fence. Dispose it when nothing shows the fence any more. */
export function createMobileUiSession(host: MobileUiHost, options: { sandbox?: UiSandbox } = {}): MobileUiSession {
  const sandbox = options.sandbox ?? mobileUiSandbox();
  const queue = settling(`${UI_REALM.dispatch}(`);
  let replied = Promise.resolve(true);
  const session = createUiBlockSession({
    compiler: sucraseCompiler,
    host: {
      environment: () => host.environment(),
      act(action) {
        queue.acted(action.kind);
        const sent = host.act(action);
        if (action.kind === "reply" && sent) replied = sent;
      },
    },
    sandbox: { createRealm: (limits, setup) => queue.watch(sandbox.createRealm(limits, setup)) },
  });
  return {
    ...session,
    kept: new Map(),
    replied: () => replied,
    send(handler, args) {
      const answered = queue.sent();
      session.dispatch(handler, args);
      return answered;
    },
  };
}
