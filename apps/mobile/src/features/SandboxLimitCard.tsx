// The card that asks before a sandbox is made at the monthly limit: this one, no, or a higher limit from now on. The same words
// and answers as the desktop (`packages/kybern-client/src/sandboxCost.ts`).
import { allowSandboxOnce, higherSandboxLimit, raiseSandboxLimit, sandboxLimitAnswers, sandboxLimitMeta, sandboxLimitTitle } from "../../../../packages/kybern-client/src/sandboxCost";
import type { ApprovalRequest, SandboxLimitCardInput } from "../state/protocol";
import { ServiceTile } from "../ui/ServiceTile";
import { RequestCardShell, RequestHeader } from "./RequestCards";
import { LastingChoice, useAnswer } from "./SandboxCards";

export function SandboxLimitCard({ approval, input }: { approval: ApprovalRequest; input: SandboxLimitCardInput }) {
  const reply = useAnswer(approval);
  const title = sandboxLimitTitle(input);
  const answers = sandboxLimitAnswers(input);
  return (
    <RequestCardShell label={title}>
      <RequestHeader mark={<ServiceTile service={input.service} size={22} />} title={title} meta={sandboxLimitMeta(input)} />
      <LastingChoice once={answers.once} yes={allowSandboxOnce} lasting={answers.raise} always={raiseSandboxLimit(higherSandboxLimit(input.status))} {...reply} />
    </RequestCardShell>
  );
}
