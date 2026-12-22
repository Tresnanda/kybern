// The thread page's half of a question asked with a block (`kui/questions.ts`): runs the block as soon as the question
// arrives, says which questions the composer answers, and stands in above the composer while the block is out of sight.
import type { LegendListRef } from "@legendapp/list/react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AccessibilityInfo, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { questionDeadline } from "../../../../packages/kybern-client/src/requestCards";
import { questionUi, QUESTION_COPY } from "../../../../packages/kybern-client/src/ui/question.ts";
import { questionsFor } from "../../../../packages/kybern-client/src/userInput";
import { answersInBlock, inSight, revealAt, type ListView } from "../kui/questionModel";
import { announceOnce, drawingOf, questionLine, sendingAnswer, setQuestionPlace, useQuestionDrawing, useQuestionsVersion, watchQuestion } from "../kui/questions";
import { useBlockPlace } from "../kui/UiBlock";
import type { ApprovalRequest } from "../state/protocol";
import { followThreadRequestProgress } from "../state/requestProgress";
import { isAsked } from "../state/turnRows";
import { Button, T } from "../ui/primitives";
import { useDeadline } from "./deadline";
import { agentFor } from "./RequestCards";
import type { ThreadRow } from "./workTreeModel";

/** A question whose block stands in the transcript, with its row's key. */
export type AskedQuestion = { approval: ApprovalRequest; key: string };
const NONE: AskedQuestion[] = [];
const titleOf = (approval: ApprovalRequest) => questionsFor(approval)[0]?.title || approval.summary;

/** `asked`: every waiting question with a block on the page. `waiting`: those the block holds, oldest first; the composer
 *  answers the first. A question whose row is not loaded is a plain card at the end of the list. */
export function useBlockQuestions(approvals: readonly ApprovalRequest[], rows: readonly ThreadRow[]) {
  const version = useQuestionsVersion();
  const asked = useMemo(() => {
    const found = approvals.filter((approval) => questionUi(approval));
    if (!found.length) return NONE;
    const keys = new Map(rows.flatMap((row) => (row.kind === "block" && isAsked(row.block) ? [[row.block.approval.id, row.key] as const] : [])));
    return found.flatMap((approval) => {
      const key = keys.get(approval.id);
      return key ? [{ approval, key }] : [];
    });
  }, [approvals, rows]);
  const waiting = useMemo(() => (asked.length ? asked.filter(({ approval }) => answersInBlock(drawingOf(approval)) && !sendingAnswer(approval.id)) : NONE), [asked, version]);
  // Still true while an answer is on its way.
  const inBlock = asked.some(({ approval }) => answersInBlock(drawingOf(approval)));
  return { asked, waiting, inBlock };
}

/** Runs one question's block for as long as the page is there, and says once that it came. */
export function QuestionWatch({ approval, focused }: { approval: ApprovalRequest; focused: boolean }) {
  const { live } = useBlockPlace();
  useEffect(() => {
    setQuestionPlace(approval.id, live, "first");
    return watchQuestion(approval);
  }, [approval.id]);
  const counts = !!questionDeadline(approval);
  useEffect(() => (counts ? followThreadRequestProgress(approval.thread_id) : undefined), [approval.thread_id, counts]);
  // The plain card announces itself.
  const said = useQuestionDrawing(approval) === "block" && focused;
  useEffect(() => {
    if (said && announceOnce(approval.id)) AccessibilityInfo.announceForAccessibility(`${QUESTION_COPY.waiting(agentFor(approval.thread_id))}. ${titleOf(approval)}`);
  }, [said, approval]);
  return null;
}

/** The list scrolls a new block into view: the card waits for that, so it is not up for the first frames. */
const AWAY_MS = 300;

/** The first waiting question the reader can't see. `look` checks again: on a scroll, a new size, another footer. */
export function useQuestionAway({ list, waiting, header, footer, lead, tail }: { list: RefObject<LegendListRef | null>; waiting: readonly AskedQuestion[]; header: number; footer: number; /** From the top of the list's content to its first row. */ lead: () => number; /** The height of what follows its last row. */ tail: () => number }) {
  const reduced = useReducedMotion();
  const [awayId, setAwayId] = useState<string | null>(null);
  const live = useRef({ waiting, header, footer, lead, tail });
  live.current = { waiting, header, footer, lead, tail };
  const found = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frame = useRef(0);

  /** The list as it stands, and where a row is in it; null before the list has laid it out. */
  const read = useCallback((key: string) => {
    const state = list.current?.getState();
    const index = state?.indexByKey(key);
    if (!state || index === undefined || !state.scrollLength) return null;
    const { header, footer, lead } = live.current;
    const top = state.positionAtIndex(index);
    const height = state.sizeAtIndex(index);
    const view: ListView = { scroll: state.scroll, height: state.scrollLength, header, footer };
    return { index, last: index === state.data.length - 1, view, measured: state.sizes.has(key), row: Number.isFinite(top) && height ? { top: top + lead(), height } : null };
  }, [list]);

  const check = useCallback(() => {
    // Only a block that draws can be missed: one still starting may yet be a card.
    const away = live.current.waiting.find(({ approval, key }) => {
      if (drawingOf(approval) !== "block") return false;
      const at = read(key);
      return !!at && !(at.row && inSight(at.row, at.view));
    });
    const next = away?.approval.id ?? null;
    if (next === found.current) return;
    found.current = next;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!next) setAwayId(null);
    else timer.current = setTimeout(() => setAwayId(found.current), AWAY_MS);
  }, [read]);
  const look = useCallback(() => {
    if (!live.current.waiting.length && !found.current) return;
    // One check a frame, however many scroll events come.
    frame.current ||= requestAnimationFrame(() => {
      frame.current = 0;
      check();
    });
  }, [check]);
  useEffect(look, [look, waiting, header, footer]);
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  /** Brings the block into the middle of what is free of the header and the composer; the screen reader goes with it. */
  const reveal = useCallback(
    async (key: string, id: string) => {
      // A row that was never drawn has no height yet: its top goes under the header, which is right for any height.
      const go = (animated: boolean) => {
        const at = read(key);
        if (!at) return;
        const from = revealAt(at.measured && at.row ? at.row.height : Infinity, at.view);
        // The list lines its last row, which a waiting question mostly is, up with its end: without `viewPosition` by the
        // whole viewport, and with it still by its own footer.
        return list.current?.scrollToIndex({ index: at.index, animated, viewPosition: 0, viewOffset: from + (at.last ? live.current.tail() : 0) });
      };
      await go(!reduced);
      // Rows on the way were estimates until they were drawn.
      const at = read(key);
      if (at && !(at.row && inSight(at.row, at.view))) await go(false);
      look();
      const line = questionLine(id);
      if (line) AccessibilityInfo.sendAccessibilityEvent(line, "focus");
    },
    [list, read, look, reduced],
  );

  const at = waiting.findIndex(({ approval }) => approval.id === awayId);
  return { away: at < 0 ? null : { ...waiting[at]!, place: waiting.length > 1 ? `${at + 1} of ${waiting.length}` : null }, look, reveal };
}

/** Above the composer while a waiting block is out of sight: who waits, for what, and the way there. */
export function QuestionAway({ approval, place, onShow }: { approval: ApprovalRequest; place: string | null; onShow: () => void }) {
  const deadline = useDeadline(approval);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingStart: 16, paddingEnd: 10, paddingVertical: 8 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <T variant="label" numberOfLines={2}>
          {QUESTION_COPY.waiting(agentFor(approval.thread_id))}
        </T>
        <T variant="footnote" tone="secondary" numberOfLines={2} style={{ fontVariant: ["tabular-nums"] }}>
          {[place, deadline && deadline.phase !== "held" ? deadline.text : titleOf(approval)].filter(Boolean).join(" · ")}
        </T>
      </View>
      <Button size="medium" label="Show the question" onPress={onShow}>
        {QUESTION_COPY.show}
      </Button>
    </View>
  );
}
