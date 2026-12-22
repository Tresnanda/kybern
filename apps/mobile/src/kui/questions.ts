// A question asked with a block, while the app runs (rules: `questionModel.ts` and the shared `ui/question.ts`).
//
//   thread page   WaitingQuestion   runs the block as soon as the question arrives, wherever the reader has scrolled, and
//   │                               settles where the question shows (`QuestionDrawing`)
//   ├─ block      AskBlock          the block waits in the transcript and answers; the composer answers in words
//   └─ card,both  ApprovalPanel     the plain question card, as for every other question
//
// The session is the block's own, kept in the bounded cache (`sessions.ts`), so what the reader set in it survives a scroll.
import { useSyncExternalStore, type RefObject } from "react";
import type { View } from "react-native";
import { questionDeadline } from "../../../../packages/kybern-client/src/requestCards.ts";
import type { ApprovalDecision, ApprovalRequest, UserMessage } from "../../../../packages/kybern-client/src/types.ts";
import type { UiHost } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { blockAnswer, lateReply, questionBlockKey, questionDrawing, questionUi, typedAnswer, type QuestionDrawing } from "../../../../packages/kybern-client/src/ui/question.ts";
import { uiBlockKey } from "../../../../packages/kybern-client/src/ui/replies.ts";
import { actOnRequest, getRequestProgress } from "../state/requestProgress";
import { approvalWaits, decideApproval, errorText } from "../state/runtime";
import { haptics } from "../ui/haptics";
import { createMobileUiSession, type MobileUiSession } from "./engine";
import { ANSWER_CONTEXT, threadHost, type UiAction } from "./host";
import { createQuestionAnswers, nextDrawing, tapSends } from "./questionModel";
import { acquireUiSession, peekUiSession, releaseUiSession } from "./sessions";

const drawings = new Map<string, QuestionDrawing>();
/** Questions whose plain card opened before the block drew: the card keeps its place, the block comes under it. */
const cardFirst = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
const changed = () => {
  version++;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

const answers = createQuestionAnswers<ApprovalRequest>({
  respond: decideApproval,
  accepted: (decision) => {
    if (decision.decision === "submit") haptics.success();
  },
  failed: (error) => {
    haptics.error();
    return errorText(error, ANSWER_CONTEXT);
  },
});
answers.subscribe(changed);

/** Changes with anything below; for a page that reads several questions at once. */
export const useQuestionsVersion = () => useSyncExternalStore(subscribe, () => version);

// ---- where it shows ----

/** Where a waiting question shows; null for any other request. */
export const drawingOf = (approval: ApprovalRequest | null): QuestionDrawing | null => (approval && questionUi(approval) ? (drawings.get(approval.id) ?? "starting") : null);
export const useQuestionDrawing = (approval: ApprovalRequest | null) => useSyncExternalStore(subscribe, () => drawingOf(approval));
export const opensCardFirst = (id: string) => cardFirst.has(id);

function settleOn(id: string, now: QuestionDrawing) {
  const next = nextDrawing(drawings.get(id), now);
  if (drawings.get(id) === next) return;
  drawings.set(id, next);
  changed();
}

/** A block that has drawn nothing by now has lost its turn: the plain card opens and stays. */
const START_MS = 4000;
const GRACE_MS = 250;

/** Runs a waiting question's block and keeps where it shows up to date, until the returned stop. */
export function watchQuestion(approval: ApprovalRequest): () => void {
  const source = questionUi(approval);
  if (!source) return () => {};
  const session = holdQuestionSession(approval);
  const read = () => settleOn(approval.id, questionDrawing(source, session.state()));
  const stop = session.subscribe(read);
  session.update(source, true);
  read();
  const giveUp = () => {
    if (session.state().status !== "streaming" || drawings.get(approval.id) === "block") return;
    cardFirst.add(approval.id);
    settleOn(approval.id, "card");
  };
  // A phone that was busy all the while hears the block's result only after this fires: one more moment for it.
  let late = setTimeout(() => (late = setTimeout(giveUp, GRACE_MS)), START_MS - GRACE_MS);
  return () => {
    clearTimeout(late);
    stop();
    dropQuestionSession(approval, session);
  };
}

// ---- the session ----

/** What the block may ask about where it is drawn; its row says, and the question outlives the row. */
type UiEnvironment = ReturnType<UiHost["environment"]>;
export type QuestionPlace = { current: UiEnvironment };
const places = new Map<string, QuestionPlace>();
export function setQuestionPlace(id: string, place: QuestionPlace, only: "always" | "first" = "always") {
  if (only === "always" || !places.has(id)) places.set(id, place);
}
const environment = (id: string): UiEnvironment => ({ ...(places.get(id)?.current ?? { dark: true, reducedMotion: false, width: 320 }) });

const sessionKey = (approval: ApprovalRequest) => uiBlockKey(questionBlockKey(approval), 0);
/** For the row that draws the block and the watch alike. */
export const holdQuestionSession = (approval: ApprovalRequest): MobileUiSession =>
  acquireUiSession(sessionKey(approval), () => createMobileUiSession({ environment: () => environment(approval.id), act: (action) => actInQuestion(approval, action) }));
export const dropQuestionSession = (approval: ApprovalRequest, session: MobileUiSession) => releaseUiSession(sessionKey(approval), session);
export const peekQuestionSession = (approval: ApprovalRequest) => peekUiSession(sessionKey(approval)) ?? null;

// ---- answering ----

/** What a question was last answered with, so a second tap on the same button says nothing twice. */
const said = new Map<string, string>();
/** The block's own handler and a `Choice` replying by itself name one answer differently: `node` is no part of it. */
const wordsOf = (action: Extract<UiAction, { kind: "reply" }>) => JSON.stringify([action.text, action.label ?? null, action.value ?? null]);

/** What the block's controls do. A reply answers the question while it waits; later it is a message like any block's. */
export function actInQuestion(approval: ApprovalRequest, action: UiAction): Promise<boolean> | void {
  const { id, thread_id: threadId } = approval;
  const host = threadHost(threadId, { message_id: questionBlockKey(approval), fence: 0 }, () => environment(id));
  if (action.kind !== "reply") return host.act(action);
  const words = wordsOf(action);
  const does = tapSends({ pending: approvalWaits(approval), sending: !!answers.sending(id), again: said.get(id) === words });
  if (does === "nothing") return Promise.resolve(false);
  said.set(id, words);
  const sent =
    does === "answer"
      ? answers.tap(approval, blockAnswer(action, action.node))
      : Promise.resolve(host.act({ ...lateReply(approval, action), ...(action.node ? { node: action.node } : {}) })).then((away) => away === true);
  return sent.then((away) => {
    if (!away && said.get(id) === words) said.delete(id);
    return away;
  });
}

export const skipQuestion = (approval: ApprovalRequest) => void answers.tap(approval, { decision: "deny" });

/** A message typed while the block waits answers it. Null when it goes as a message: it holds more than words, or an
 *  answer is already on its way. Rejects like any send, and the composer keeps the words. */
export function replyToQuestion(approval: ApprovalRequest, message: Pick<UserMessage, "parts">): Promise<void> | null {
  const decision = typedAnswer(message);
  return decision && answers.send(approval, decision);
}

/** The answer on its way, and what went wrong with the last one. */
export const sendingAnswer = (id: string): ApprovalDecision | null => answers.sending(id);
export const useSendingAnswer = (id: string) => useSyncExternalStore(subscribe, () => answers.sending(id));
export const useAnswerFailure = (id: string) => useSyncExternalStore(subscribe, () => answers.failure(id));
export const settleQuestion = answers.settle;

// ---- the deadline ----

const paused = new Map<string, ReturnType<typeof setTimeout>>();
/** The countdown stops while the reader answers (a touch in the block, a key in the composer) and goes on 5 s later. */
export function touchQuestion(approval: ApprovalRequest) {
  const { id, thread_id: threadId } = approval;
  if (!questionDeadline(approval) || getRequestProgress(id)?.phase === "held") return;
  const timer = paused.get(id);
  if (timer) clearTimeout(timer);
  else void actOnRequest(id, "pause", undefined, threadId).catch(() => {});
  paused.set(
    id,
    setTimeout(() => {
      paused.delete(id);
      void actOnRequest(id, "resume", undefined, threadId).catch(() => {});
    }, 5000),
  );
}

// ---- the screen reader ----

const announced = new Set<string>();
/** True once per question, for as long as the app runs. */
export function announceOnce(id: string): boolean {
  if (announced.has(id)) return false;
  announced.add(id);
  return true;
}
/** The line under a waiting block, where Show leaves the screen reader. */
const lines = new Map<string, RefObject<View | null>>();
export function setQuestionLine(id: string, line: RefObject<View | null>) {
  lines.set(id, line);
  return () => {
    if (lines.get(id) === line) lines.delete(id);
  };
}
export const questionLine = (id: string) => lines.get(id)?.current ?? null;
