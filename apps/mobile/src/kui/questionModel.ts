// The rules of a question asked with a block (`kybern_ask_user` with `ui`), without the app: where it shows, what a tap
// sends, and whether it is in sight. The shared half is `packages/kybern-client/src/ui/question.ts`; `questions.ts` keeps
// the state, `AskBlock.tsx` and `features/WaitingQuestion.tsx` draw it.
import type { QuestionDrawing } from "../../../../packages/kybern-client/src/ui/question.ts";
import type { ApprovalDecision, ApprovalRequest } from "../../../../packages/kybern-client/src/types.ts";

/** Where a question shows after `now`. Once the plain card has opened it stays: the reader may be answering in it. */
export function nextDrawing(before: QuestionDrawing | undefined, now: QuestionDrawing): QuestionDrawing {
  if (now === "card") return "card";
  if (now === "starting") return before ?? "starting";
  return before === "card" || before === "both" ? "both" : now;
}

/** The block holds the question, so the composer is free: what is typed there answers in words. */
export const answersInBlock = (drawing: QuestionDrawing | null): boolean => drawing === "block" || drawing === "starting";

/** What stands where the agent asked. `now`: what the block's session says; `drawing`: what was settled on while it waits. */
export function askParts({ now, drawing, waiting, sending }: { now: QuestionDrawing; drawing: QuestionDrawing | null; waiting: boolean; sending: boolean }): { block: boolean; plain: boolean; bar: boolean } {
  // Nothing to draw: the row any question has, its card while it waits and its record afterwards.
  if (now === "card") return { block: false, plain: true, bar: false };
  const plain = waiting && !answersInBlock(drawing);
  return { block: !(plain && now === "starting"), plain, bar: waiting && !sending && !plain && now !== "starting" };
}

/** What a tap on a control that replies does. `again`: it says exactly what the question was last answered with. */
export function tapSends({ pending, sending, again }: { pending: boolean; sending: boolean; again: boolean }): "answer" | "message" | "nothing" {
  if (pending) return sending ? "nothing" : "answer";
  return again ? "nothing" : "message";
}

/** The list as the reader sees it: it runs on under the floating header and the composer. */
export interface ListView {
  scroll: number;
  height: number;
  header: number;
  footer: number;
}

/** This much of the block in sight is enough to know what waits. */
const IN_SIGHT = 160;

/** `top` is in the list's content, as `scroll` is. */
export function inSight(row: { top: number; height: number }, view: ListView): boolean {
  const from = Math.max(row.top, view.scroll + view.header);
  const to = Math.min(row.top + row.height, view.scroll + view.height - view.footer);
  return to - from >= Math.max(1, Math.min(IN_SIGHT, row.height / 4));
}

/** How far below the list's top Show brings the block: the middle of the free space, or under the header when it is taller. */
export function revealAt(height: number, view: Omit<ListView, "scroll">): number {
  const room = view.height - view.header - view.footer;
  return Math.round(view.header + Math.max(12, (room - height) / 2));
}

/** Where the list has to scroll for a card to be seen whole; null when it is already. One taller than the room shows its top. */
export function revealOffset(card: { top: number; height: number }, view: ListView): number | null {
  const from = view.scroll + view.header;
  const to = view.scroll + view.height - view.footer;
  if (card.top >= from && card.top + card.height <= to) return null;
  return Math.max(0, card.top - revealAt(card.height, view));
}

type Asked = Pick<ApprovalRequest, "id" | "thread_id">;

/**
 * The answers on their way, one per question at most. An answer counts as given from the tap until the transcript holds the
 * outcome (`settle`), or until it could not be sent: then the question is open again.
 */
export function createQuestionAnswers<A extends Asked>(options: { respond: (approval: A, decision: ApprovalDecision) => Promise<unknown>; accepted?: (decision: ApprovalDecision) => void; failed?: (error: unknown) => string }) {
  const sending = new Map<string, ApprovalDecision>();
  const failures = new Map<string, string>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());

  /** Null when another answer is on its way; rejects when the question was not answered. */
  function send(approval: A, decision: ApprovalDecision): Promise<void> | null {
    const { id } = approval;
    if (sending.has(id)) return null;
    sending.set(id, decision);
    failures.delete(id);
    changed();
    return options.respond(approval, decision).then(
      () => options.accepted?.(decision),
      (error) => {
        sending.delete(id);
        changed();
        throw error;
      },
    );
  }

  return {
    send,
    /** A control's answer: whether it was taken. What went wrong stands beside the question (`failure`). */
    async tap(approval: A, decision: ApprovalDecision): Promise<boolean> {
      const sent = send(approval, decision);
      if (!sent) return false;
      try {
        await sent;
        return true;
      } catch (error) {
        failures.set(approval.id, options.failed?.(error) ?? "");
        changed();
        return false;
      }
    },
    /** The transcript has the outcome: nothing is on its way any more. */
    settle(id: string) {
      const had = sending.delete(id);
      if (failures.delete(id) || had) changed();
    },
    sending: (id: string): ApprovalDecision | null => sending.get(id) ?? null,
    failure: (id: string): string | null => failures.get(id) ?? null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
