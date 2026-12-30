// A failed turn the daemon could name (signed out, a usage limit, no connection, ...), in the words `describeTurnFailure` writes for a phone:
// what happened, and what to do on the computer that ran it, drawn by the shared Problem component (`ui/Problem.tsx`). A phone runs no
// fix, so there are no buttons, except to choose a sign-in that Kybern already has; the agent's own text sits behind Show details.
import { useMemo, useState, type ReactNode } from "react";
import { describeTurnFailure } from "../../../../packages/kybern-client/src/problems";
import type { Problem } from "../../../../packages/kybern-client/src/types";
import { sendFollowUp } from "../state/followUp";
import { kybernsSignIn, problemLook, problemModel, type ProblemModel } from "../state/problems";
import { activeEnvironment, machineHub, machineNameFor, rpc, threadMachine, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { failedToast } from "../ui/failedToast";
import { ErrorBanner, type Fix } from "../ui/Problem";

const providerOf = (snapshot: ThreadState) => snapshot.thread?.provider;
const boxedOf = (snapshot: ThreadState) => !!snapshot.thread?.sandbox;

/** The failed turn as a Problem banner, or `fallback` (the agent's text sorted by its words) when the daemon did not name the cause. */
export function TurnProblemLine({ threadId, turnId, error, problem, fallback }: { threadId: string; turnId: string; error: string; problem?: Problem; fallback: ReactNode }) {
  const fixes = useKybernsSignIn(threadId, turnId, problem);
  const provider = useThreadValue(threadId, providerOf);
  const boxed = useThreadValue(threadId, boxedOf);
  const model = useMemo<ProblemModel | null>(() => {
    if (!problem || !provider) return null;
    // Something about the thread's sandbox: fixed in Kybern on the computer the thread belongs to.
    if (problem.subject?.startsWith("sandbox_"))
      return { ...problemModel(Object.assign(new Error(problem.detail ?? error), { data: { problem } }), { action: "run the agent", machine: machineNameFor({ thread_id: threadId }) }), actions: [] };
    const view = describeTurnFailure({ error, problem }, { provider: provider.kind, instance: provider.instance, machine: activeEnvironment()?.name, phone: true, ...(boxed ? { sandbox: true } : {}) });
    if (!view) return null;
    const { tone, icon } = problemLook(view.kind);
    return { kind: view.kind, subject: view.subject, tone, icon, title: view.title, body: view.body, actions: [], detail: view.detail };
  }, [error, problem, provider, boxed, threadId]);
  return model ? <ErrorBanner error={model} fixes={fixes} /> : <>{fallback}</>;
}

/** "Use Kybern's sign-in": chosen on the computer the thread belongs to, and then the turn's message goes again. */
function useKybernsSignIn(threadId: string, turnId: string, problem?: Problem): Fix[] | undefined {
  const [busy, setBusy] = useState(false);
  const own = kybernsSignIn(problem);
  const sent = useThreadValue(threadId, (snapshot) => (own ? snapshot.blocks.find((block) => block.kind === "user" && block.turnId === turnId) : undefined));
  if (!own) return undefined;
  const use = async () => {
    await rpc("sandbox.sign_ins.prefer", { agent: own.agent, prefer: "kybern" }, threadMachine(threadId) ?? machineHub().machineOfThread(threadId));
    if (sent?.kind === "user") await sendFollowUp(threadId, sent.message.parts);
  };
  const onPress = () => {
    if (busy) return;
    setBusy(true);
    use()
      .catch((e) => failedToast(e, "use Kybern’s sign-in", { params: { thread_id: threadId } }))
      .finally(() => setBusy(false));
  };
  return [{ label: own.label, onPress }];
}
