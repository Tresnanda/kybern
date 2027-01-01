// The cards about phones that an agent brings up. The same words and answers as the desktop (`packages/kybern-client/src/phoneCards.ts`).
import {
  PHONES_ANSWERS,
  PHONES_QUESTION,
  phoneSandboxAnswers,
  phoneSandboxMeta,
  phoneSandboxTitle,
} from "../../../../packages/kybern-client/src/phoneCards";
import type { ApprovalRequest, PhoneSandboxCardInput } from "../../../../packages/kybern-client/src/types";
import { RequestCardShell, RequestHeader } from "./RequestCards";
import { Choice, useAnswer } from "./SandboxAgentCards";
import { ServiceTile } from "../ui/ServiceTile";

/** One answer for every machine, as in the desktop's Phone panel. */
export function PhonesQuestionCard({ approval }: { approval: ApprovalRequest }) {
  const reply = useAnswer(approval);
  return (
    <RequestCardShell label={PHONES_QUESTION}>
      <RequestHeader icon="iphone" title={PHONES_QUESTION} />
      <Choice no={PHONES_ANSWERS.deny} yes={{ label: PHONES_ANSWERS.allow, decision: { decision: "allow_always" } }} {...reply} />
    </RequestCardShell>
  );
}

export function PhoneSandboxCard({ approval, input }: { approval: ApprovalRequest; input: PhoneSandboxCardInput }) {
  const reply = useAnswer(approval);
  const title = phoneSandboxTitle(input);
  const answers = phoneSandboxAnswers(input);
  return (
    <RequestCardShell label={title}>
      <RequestHeader mark={<ServiceTile service={input.service} size={20} />} title={title} meta={phoneSandboxMeta(input)} />
      <Choice no={answers.deny} yes={{ label: answers.short, decision: { decision: "allow_once" } }} {...reply} />
    </RequestCardShell>
  );
}
