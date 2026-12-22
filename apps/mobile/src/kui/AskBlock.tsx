// A question asked with a block, where the agent asked it (state: `questions.ts`, rules: `questionModel.ts`).
//
//   AskBlock
//   ├─ UiBlockView   the block; its controls answer the question
//   ├─ `plain`       the row any question has: the card beside a block that can't answer, or in place of one that can't be
//   │                drawn, and the record afterwards
//   └─ the line      while it waits: who waits, the countdown of a deadline, Skip. Afterwards, only what the block itself
//                    can't show ("Skipped", what the reader typed). It keeps its room until the agent's next step comes in
//                    under it, so an answer moves nothing.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, View } from "react-native";
import { requestRecord } from "../../../../packages/kybern-client/src/requestCards.ts";
import type { Block } from "../../../../packages/kybern-client/src/transcript.ts";
import type { ApprovalRequest } from "../../../../packages/kybern-client/src/types.ts";
import type { UiBlockState } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { questionBlockKey, questionDrawing, questionOutcome, questionReplies, questionUi, QUESTION_COPY } from "../../../../packages/kybern-client/src/ui/question.ts";
import { unshownAnswer } from "../../../../packages/kybern-client/src/ui/replies.ts";
import { useDeadline } from "../features/deadline";
import { agentFor, RequestRecordLine } from "../features/RequestCards";
import { useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { Icon, T, Tap } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import type { MobileUiSession } from "./engine";
import { askParts } from "./questionModel";
import {
  actInQuestion,
  dropQuestionSession,
  holdQuestionSession,
  opensCardFirst,
  peekQuestionSession,
  setQuestionLine,
  setQuestionPlace,
  settleQuestion,
  skipQuestion,
  touchQuestion,
  useAnswerFailure,
  useQuestionDrawing,
  useSendingAnswer,
} from "./questions";
import { useTextFactor } from "./render/context";
import { textWidth } from "./render/metrics";
import { useBlockReplies } from "./replies";
import { Answered, UiBlockView, useBlockPlace, useTakesMessages } from "./UiBlock";

type AskedBlock = Extract<Block, { kind: "approval" }>;

const IDLE: UiBlockState = { status: "streaming", revision: 0, nodes: [], animating: false };
const never = () => () => {};
const useSessionState = (session: MobileUiSession | null) =>
  useSyncExternalStore(
    useMemo(() => session?.subscribe.bind(session) ?? never, [session]),
    () => session?.state() ?? IDLE,
  );

export function AskBlock({ block, threadId, active, plain }: { block: AskedBlock; threadId: string; active: boolean; plain: ReactNode }) {
  const { approval, decision } = block;
  const id = approval.id;
  const source = questionUi(approval) ?? "";
  const waiting = !decision;

  const { ref, onLayout, width, live } = useBlockPlace();
  useLayoutEffect(() => setQuestionPlace(id, live), [id, live]);
  // A waiting block runs already (`watchQuestion`), and a warm one was drawn before: it is there on the first frame.
  const [session, setSession] = useState(() => peekQuestionSession(approval));
  useEffect(() => {
    const held = holdQuestionSession(approval);
    setSession(held);
    return () => dropQuestionSession(approval, held);
  }, [id]);
  useEffect(() => {
    session?.update(source, true);
  }, [session, source]);
  useEffect(() => {
    session?.setVisible(active);
  }, [session, active]);
  const state = useSessionState(session);

  const drawing = useQuestionDrawing(waiting ? approval : null);
  const sending = useSendingAnswer(id);
  useEffect(() => {
    if (decision) settleQuestion(id);
  }, [id, decision]);

  // An answer counts from the tap; when it could not be sent the question is open again.
  const given = decision ?? sending;
  const from = useMemo(() => ({ message_id: questionBlockKey(approval), fence: 0 }), [id]);
  const later = useBlockReplies(threadId, from);
  const replies = useMemo(() => questionReplies(approval, given, later), [approval, given, later]);
  const takes = useTakesMessages(threadId);
  const act = useMemo(() => (action: Parameters<typeof actInQuestion>[1]) => void actInQuestion(approval, action), [approval]);

  const parts = askParts({ now: questionDrawing(source, state), drawing, waiting, sending: !!sending });
  const { room, onLine } = useLineRoom(threadId, parts.bar);

  const record = decision ? requestRecord(approval, decision, true, undefined, block.answeredBy) : null;
  const answer = record ? null : unshownAnswer(state.nodes, replies);
  const outcome = record || answer || later ? null : questionOutcome(given, agentFor(threadId), block.answeredBy);
  // One tree for every case: a card the reader is answering in stays mounted when the block draws after all.
  const card = parts.plain ? <View key="plain">{plain}</View> : null;
  const under = opensCardFirst(id);
  return (
    <View
      ref={ref}
      onLayout={onLayout}
      onTouchStart={waiting && !parts.plain ? () => touchQuestion(approval) : undefined}
      style={parts.block ? { minWidth: 0, marginTop: 6, marginBottom: 18, gap: 16 } : { minWidth: 0 }}
    >
      {under ? card : null}
      {parts.block ? (
        <View key="block" style={{ minWidth: 0 }}>
          {session ? <UiBlockView session={session} source={source} live={waiting && state.status === "streaming"} width={width} threadId={threadId} act={act} replies={replies} canReply={waiting || takes} outcomeBelow /> : null}
          <View style={{ minHeight: room }}>
            {parts.bar ? (
              <WaitingLine approval={approval} width={width} onHeight={onLine} />
            ) : record ? (
              <View style={{ marginTop: 6 }}>
                <RequestRecordLine record={record} />
              </View>
            ) : answer ? (
              <Answered label={answer.label} />
            ) : outcome ? (
              <Outcome {...outcome} />
            ) : null}
          </View>
        </View>
      ) : null}
      {under ? null : card}
    </View>
  );
}

const steps = (snapshot: ThreadState) => snapshot.blocks.length;

/** The height the line leaves behind when it goes, until something new stands under the block. */
function useLineRoom(threadId: string, shown: boolean) {
  const now = useThreadValue(threadId, steps);
  const left = useRef({ height: 0, steps: -1 });
  useLayoutEffect(() => {
    if (shown) left.current.steps = now;
  }, [shown, now]);
  // Given up for good: the count of steps falls again when the turn folds its work, and the room would come back.
  if (!shown && left.current.steps !== now) left.current = { height: 0, steps: -1 };
  const onLine = useCallback((height: number) => {
    left.current.height = height;
  }, []);
  return { room: shown ? 0 : left.current.height, onLine };
}

const HOLD = "Wait for me";
const LINE = 13;
/** The least a sentence beside the buttons may have: the countdown's two lines, or who waits. */
const WORDS = { long: 160, short: 100 };

function WaitingLine({ approval, width, onHeight }: { approval: ApprovalRequest; width: number; onHeight: (height: number) => void }) {
  const failure = useAnswerFailure(approval.id);
  const deadline = useDeadline(approval);
  const counts = deadline && deadline.phase !== "held";
  const factor = useTextFactor();
  const buttons = Math.max(44, textWidth(QUESTION_COPY.skip, LINE) * factor) + (counts ? 16 + textWidth(HOLD, LINE) * factor : 0);
  const beside = width - 16 - buttons >= WORDS[counts || failure ? "long" : "short"] * factor;
  const line = useRef<View>(null);
  useEffect(() => setQuestionLine(approval.id, line), [approval.id]);
  useEffect(() => {
    if (failure) AccessibilityInfo.announceForAccessibility(failure);
  }, [failure]);
  // The words change length as the countdown pauses and go when it is held; under a finger the line only ever grows.
  const [tallest, setTallest] = useState(0);
  return (
    <View
      onLayout={(e) => {
        const height = Math.ceil(e.nativeEvent.layout.height);
        onHeight(height);
        if (counts && height > tallest) setTallest(height);
      }}
      style={{ flexDirection: beside ? "row" : "column", alignItems: beside ? "center" : "stretch", columnGap: 16, paddingTop: 8, minHeight: tallest || undefined }}
    >
      <View ref={line} accessible style={[beside ? { flex: 1, minWidth: 0 } : null, { gap: 2, paddingVertical: 6 }]}>
        <T variant="footnote" tone="secondary">
          {QUESTION_COPY.waiting(agentFor(approval.thread_id))}
        </T>
        {failure ? (
          <T variant="footnote" tone="negative">
            {failure}
          </T>
        ) : counts ? (
          <T variant="footnote" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
            {deadline.text.replace(/ (\S+)$/, "\u00a0$1")}
          </T>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 16 }}>
        {counts ? <LineAction label={HOLD} disabled={deadline.holding} onPress={deadline.hold} /> : null}
        <LineAction label={QUESTION_COPY.skip} spoken="Skip the question" onPress={() => skipQuestion(approval)} />
      </View>
    </View>
  );
}

function LineAction({ label, spoken = label, disabled, onPress }: { label: string; spoken?: string; disabled?: boolean; onPress: () => void }) {
  return (
    <Tap label={spoken} disabled={disabled} onPress={onPress} style={{ justifyContent: "center", alignItems: "flex-end" }}>
      <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>
        {label}
      </T>
    </Tap>
  );
}

function Outcome({ kind, text }: { kind: "replied" | "ended"; text: string }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, marginTop: 10, minWidth: 0 }}>
      {kind === "replied" ? (
        <View style={{ paddingTop: 2 }}>
          <Icon name="checkmark" size={15} color={colors.secondary} />
        </View>
      ) : null}
      <T variant="footnote" tone="secondary" selectable style={{ flexShrink: 1 }}>
        {text}
      </T>
    </View>
  );
}
