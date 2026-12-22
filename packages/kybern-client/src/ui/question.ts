// A question asked with a Kybern UI block (`kybern_ask_user` with `ui`), as every client reads it.
//
// The card is an ordinary `AskUserQuestion` approval whose `input` also carries the block: a client that does not know this
// file shows the plain question, and so does one that does when the block cannot be drawn (`questionDrawing`). A control of
// the block that replies answers the card (`blockAnswer`), typing in the composer answers it in words (`typedAnswer`), and
// the decision, kept in the transcript, is what the block reads as answered from afterwards (`questionReplies`).

import { DAEMON_RESTARTED, questionsFor, replyLabel } from "../userInput.ts";
import { autoAnswer, chosenAnswers, replyInChatMessage, TIMED_OUT, TURN_ENDED } from "../requestCards.ts";
import type { ApprovalDecision, ApprovalRequest, RequestAnswerer, ToolCall, UserMessage } from "../types.ts";
import type { UiBlockState, UiHostAction, UiNode } from "./contract.ts";
import { isHandlerRef } from "./contract.ts";
import type { UiAnswer, UiBlockReplies } from "./replies.ts";

type Question = Pick<ApprovalRequest, "id" | "tool_name" | "input" | "tool_call_id">;
type Reply = Extract<UiHostAction, { kind: "reply" }>;

/** The block a question is asked with, or null for a plain question and any other card. The daemon's own cards have no tool
 *  call, so nothing a harness puts in its input counts. */
export function questionUi(approval: Question | null | undefined): string | null {
  if (!approval || approval.tool_name !== "AskUserQuestion" || approval.tool_call_id) return null;
  const input = approval.input as Record<string, unknown> | null;
  const ui = input && typeof input === "object" ? input.ui : null;
  return typeof ui === "string" && ui.trim() ? ui : null;
}

/** Whether a tool call is the one that asked with a block: the block stands for it. Harnesses name Kybern's tools each their
 *  own way ("mcp__kybern__kybern_ask_user"), and some wrap the arguments. */
export function asksWithBlock(call: Pick<ToolCall, "name" | "input">): boolean {
  if (!call.name.endsWith("kybern_ask_user")) return false;
  const input = recordOf(call.input);
  return typeof (input?.ui ?? recordOf(input?.arguments)?.ui) === "string";
}

/** Names the block where a fence would have its message (`ReplySource.message_id`, with fence 0). */
export const questionBlockKey = (approval: Pick<ApprovalRequest, "id">): string => `approval:${approval.id}`;

const LABEL = 200;

/** The decision a control of the block makes. `node`: the `Choice` that replied by itself. */
export function blockAnswer(reply: Pick<Reply, "text" | "label" | "value">, node?: string): ApprovalDecision {
  const whole = replyLabel(reply);
  const label = whole.length > LABEL ? `${whole.slice(0, LABEL - 1)}…` : whole;
  return {
    decision: "submit",
    response: { ui: { label, ...(reply.text !== label ? { text: reply.text } : {}), ...(reply.value !== undefined ? { value: reply.value } : {}), ...(node !== undefined ? { node } : {}) } },
  };
}

/** The decision a message typed in the composer makes, or null when it holds more than words: that goes as a message. */
export function typedAnswer(message: Pick<UserMessage, "parts">): ApprovalDecision | null {
  if (!message.parts.every((part) => part.type === "text")) return null;
  const reply = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("").trim();
  return reply ? { decision: "submit", response: { reply } } : null;
}

/** A reply given once the agent stopped waiting. It goes as an ordinary message, so it says which question it answers. */
export function lateReply(approval: Pick<ApprovalRequest, "tool_name" | "input" | "questions">, reply: Reply): Reply {
  const question = questionsFor(approval)[0]?.title;
  return question ? { ...reply, label: reply.label ?? reply.text, text: replyInChatMessage(question, reply.text) } : reply;
}

const recordOf = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** What the block reads as answered from: its own control's answer, or the plain card's (a phone, another agent, the
 *  default a deadline picked). `later`: replies sent as messages since (`createUiReplies`). */
export function questionReplies(approval: Pick<ApprovalRequest, "tool_name" | "questions">, decision: ApprovalDecision | null, later: UiBlockReplies | null = null): UiBlockReplies | null {
  const answer = decision?.decision === "submit" ? answerOf(approval, decision) : null;
  if (!answer) return later;
  return { answers: [answer, ...(later?.answers ?? [])], fixAsked: later?.fixAsked ?? false };
}

function answerOf(approval: Pick<ApprovalRequest, "tool_name" | "questions">, decision: Extract<ApprovalDecision, { decision: "submit" }>): UiAnswer | null {
  const response = recordOf(decision.response);
  const block = recordOf(response?.ui);
  if (block && typeof block.label === "string") {
    return {
      label: block.label,
      text: typeof block.text === "string" ? block.text : block.label,
      ...(block.value !== undefined ? { value: block.value } : {}),
      ...(typeof block.node === "string" ? { node: block.node } : {}),
    };
  }
  if (response?.reply !== undefined) return null;
  const label = chosenAnswers(approval, decision).join(", ");
  return label ? { label, text: label } : null;
}

/** The quiet line under a settled block, for an outcome its controls cannot show. Null when they (or `requestRecord`: the
 *  default a deadline picked, another agent's answer, a restart) say it, and while it waits. */
export function questionOutcome(decision: ApprovalDecision | null, agent: string, answeredBy?: RequestAnswerer | null): { kind: "replied" | "ended"; text: string } | null {
  if (!decision || answeredBy || autoAnswer(decision)) return null;
  if (decision.decision === "submit") {
    const reply = recordOf(decision.response)?.reply;
    return typeof reply === "string" ? { kind: "replied", text: `You replied: ${reply}` } : null;
  }
  if (decision.decision !== "deny" || decision.reason === DAEMON_RESTARTED) return null;
  const reason = decision.reason ?? "";
  if (reason === TIMED_OUT) return { kind: "ended", text: `Timed out, ${agent} went on without it` };
  if (reason === TURN_ENDED) return { kind: "ended", text: "The turn ended before an answer" };
  return { kind: "ended", text: "Skipped" };
}

/**
 * Where a waiting question shows. `starting`: the block has not run yet. `block`: the block answers. `both`: the block draws,
 * but nothing in it can answer, so the plain question stands beside it. `card`: the block cannot be drawn, the plain
 * question stands alone.
 */
export type QuestionDrawing = "starting" | "block" | "both" | "card";

export function questionDrawing(source: string, state: Pick<UiBlockState, "status" | "nodes">): QuestionDrawing {
  if (state.status === "failed") return "card";
  if (state.status === "streaming") return "starting";
  if (!state.nodes.some((node) => node.kind !== "error")) return "card";
  return canAnswer(source, state.nodes) ? "block" : "both";
}

/** Whether the reader can answer in the block: now, or behind a step or a tab it opens (then only the source says so). */
function canAnswer(source: string, nodes: readonly UiNode[]): boolean {
  const calls = /\bkybern\b/.test(source) && /\breply\b/.test(source);
  if (!calls && !choicesReply(source)) return false;
  // A part that failed may be the very one that would have replied.
  return !someNode(nodes, (node) => node.kind === "error") || someNode(nodes, (node) => node.kind === "element" && (repliesItself(node) || (calls && Object.values(node.props).some(isHandlerRef))));
}

const someNode = (nodes: readonly UiNode[], test: (node: UiNode) => boolean): boolean => nodes.some((node) => test(node) || (node.kind === "element" && someNode(node.children, test)));
const repliesItself = (node: Extract<UiNode, { kind: "element" }>) => node.type === "Choice" && !isHandlerRef(node.props.onChoose) && Array.isArray(node.props.options) && node.props.options.length > 0;

/** Whether the source holds a `Choice` without `onChoose`: one that replies by itself. */
function choicesReply(source: string): boolean {
  for (const { index } of source.matchAll(/<Choice\b/g)) {
    let depth = 0;
    let end = index;
    while (end < source.length && (depth > 0 || source[end] !== ">")) {
      if (source[end] === "{") depth++;
      else if (source[end] === "}") depth--;
      end++;
    }
    if (!/\bonChoose\b/.test(source.slice(index, end))) return true;
  }
  return false;
}

export const QUESTION_COPY = {
  waiting: (agent: string) => `${agent} is waiting for your answer`,
  skip: "Skip",
  show: "Show",
  placeholder: "Or reply in your own words",
} as const;
