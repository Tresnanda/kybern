// The agents a thread's sandbox can run (`sandbox.sign_ins.list`), read from the computer the thread belongs to while the
// thread runs in a sandbox. Empty for any other thread, and until that computer answers.
import { useEffect, useMemo, useState } from "react";
import { sandboxProviders } from "../../../../packages/kybern-client/src/sandboxAgentChoice";
import type { ProviderStatus, SandboxSignIn, Thread } from "../../../../packages/kybern-client/src/types";
import { useComposerProviders } from "./machineProviders";
import { machineHub, rpc, threadMachine } from "./runtime";

const NONE: SandboxSignIn[] = [];

export function useSandboxSignIns(thread: Pick<Thread, "id" | "sandbox"> | null | undefined): SandboxSignIn[] {
  const id = thread?.sandbox ? thread.id : null;
  const [read, setRead] = useState<{ id: string; signIns: SandboxSignIn[] } | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    void rpc("sandbox.sign_ins.list", {}, threadMachine(id) ?? machineHub().machineOfThread(id)).then(
      ({ sign_ins }) => { if (live) setRead({ id, signIns: sign_ins }); },
      () => { /* The sheet keeps the thread's own agent; the next open asks again. */ },
    );
    return () => { live = false; };
  }, [id]);
  return id && read?.id === id ? read.signIns : NONE;
}

/** The agents a composer offers: a sandbox thread's are the ones its sandbox runs, with their sandbox models; any other
 *  thread's are its machine's (`useComposerProviders`). */
export function useComposerAgents(thread: Thread | null | undefined): { providers: ProviderStatus[]; sandbox: boolean } {
  const machine = useComposerProviders(thread);
  const signIns = useSandboxSignIns(thread);
  const sandbox = !!thread?.sandbox && signIns.length > 0;
  const providers = useMemo(() => (sandbox ? sandboxProviders(signIns, machine) : machine), [sandbox, signIns, machine]);
  return { providers, sandbox };
}
