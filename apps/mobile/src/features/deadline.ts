// A question's countdown, for its card, its block and the card above the composer: how it reads now, and Wait for me.
import { useEffect, useState } from "react";
import { deadlineState, defaultOption, formatCountdown, questionDeadline } from "../../../../packages/kybern-client/src/requestCards";
import { questionsFor } from "../../../../packages/kybern-client/src/userInput";
import type { ApprovalRequest } from "../state/protocol";
import { actOnRequest, useRequestProgress } from "../state/requestProgress";

/** Null without a deadline. */
export function useDeadline(approval: ApprovalRequest) {
  const deadline = questionDeadline(approval);
  const progress = useRequestProgress(approval.id);
  const [now, setNow] = useState(Date.now);
  const [holding, setHolding] = useState(false);
  const runs = !!deadline && progress?.phase !== "held";
  useEffect(() => {
    if (!runs) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runs]);
  if (!deadline) return null;
  const questions = questionsFor(approval);
  const at = questions.length === 1 ? defaultOption(deadline, questions[0]!) : -1;
  const chosen = at >= 0 ? questions[0]!.options[at]!.label : null;
  const { phase, remainingMs } = deadlineState(deadline, progress, now);
  const time = formatCountdown(remainingMs);
  return {
    phase,
    text:
      phase === "held"
        ? "Kybern waits for your answer."
        : phase === "paused"
          ? `Paused while you choose. ${time} left`
          : `Going with ${chosen ? `“${chosen}”` : "the defaults"} in ${time} unless you pick`,
    holding,
    hold() {
      setHolding(true);
      void actOnRequest(approval.id, "hold", undefined, approval.thread_id).catch(() => setHolding(false));
    },
  };
}
