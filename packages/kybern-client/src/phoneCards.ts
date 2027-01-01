// The two cards about phones that an agent brings up, in the words both apps share: whether agents may use phones at all, which is
// the Phone panel's question and has one answer for every machine, and whether one may use the phone of a sandbox, a new one or those
// that exist.
import { sandboxPrice, sandboxServiceName } from "./sandboxes.ts";
import { PHONE_SANDBOX_TOOL, PHONES_AGENTS_TOOL, type ApprovalRequest, type PhoneSandboxCardInput } from "./types.ts";

type Card = Pick<ApprovalRequest, "tool_name" | "input">;

export const PHONES_QUESTION = "Let agents use phones?";
export const PHONES_ANSWERS = { allow: "Allow", deny: "Don’t allow" } as const;
/** The card that asks whether agents may use phones. */
export const isPhonesQuestion = (approval: Pick<Card, "tool_name">): boolean => approval.tool_name === PHONES_AGENTS_TOOL;

/** The card that asks before an agent uses the phone of a sandbox. */
export function phoneSandboxCardInput(approval: Card): PhoneSandboxCardInput | null {
  if (approval.tool_name !== PHONE_SANDBOX_TOOL) return null;
  const input = approval.input as unknown as PhoneSandboxCardInput | null;
  return input && typeof input === "object" && typeof input.service === "string" ? input : null;
}

/** What comes with the sandbox. A newer daemon can have another kind. */
const PHONES: Record<string, string> = { android: "an Android phone", ios: "an iPhone" };
const phoneOf = (input: Pick<PhoneSandboxCardInput, "phone">) => PHONES[input.phone] ?? "a phone";

export const phoneSandboxTitle = (input: Pick<PhoneSandboxCardInput, "phone" | "existing">): string =>
  input.existing ? "Let this chat use phones in sandboxes?" : `Start ${phoneOf(input)} in a sandbox?`;

/** "Boat bills about $0.25 an hour while it’s awake.", or "Waking one costs about $0.25 an hour at Boat." */
export function phoneSandboxMeta(input: PhoneSandboxCardInput): string {
  const price = sandboxPrice(input);
  const service = input.service_name || sandboxServiceName(input.service);
  if (input.existing) return `Waking one costs ${price ? `about ${price}` : "money"} at ${service}.`;
  return `${service} bills ${price ? `about ${price}` : "you"} while it’s awake.`;
}

/** `short` stands beside the no on a phone, under the question. */
export const phoneSandboxAnswers = (input: Pick<PhoneSandboxCardInput, "existing">): { start: string; short: string; deny: string } =>
  input.existing
    ? { start: PHONES_ANSWERS.allow, short: PHONES_ANSWERS.allow, deny: PHONES_ANSWERS.deny }
    : { start: "Start sandbox", short: "Start", deny: "Don’t start" };

/** What the transcript calls the thing that was asked for, after "Allowed" or "Declined". */
export const phoneCardSubject = (approval: Card): string | null => {
  if (isPhonesQuestion(approval)) return "phones for agents";
  const sandbox = phoneSandboxCardInput(approval);
  return sandbox && (sandbox.existing ? "phones in sandboxes" : `${phoneOf(sandbox)} in a sandbox`);
};
