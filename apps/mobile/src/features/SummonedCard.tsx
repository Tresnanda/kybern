// A waiting agent's card in the thread it works for, brought into view when "Needs input" on that agent was tapped, here, in the
// Agents sheet or in Activity (`state/surfaced.ts`). A card that is in view already stays where it is.
import type { LegendListRef } from "@legendapp/list/react-native";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import { AccessibilityInfo, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import type { SurfacedRequest } from "../../../../packages/kybern-client/src/surfacedRequests";
import { revealOffset } from "../kui/questionModel";
import { takeReveal, useSummonedCard } from "../state/surfaced";
import { DelegatedRequest } from "./Approvals";

const measure = (view: View) => new Promise<{ y: number; height: number }>((resolve) => view.measureInWindow((_x, y, _width, height) => resolve({ y, height })));

export function SummonedCard({
  threadId,
  request,
  list,
  header,
  footer,
  ready,
  moveList,
}: {
  threadId: string;
  request: SurfacedRequest;
  list: RefObject<LegendListRef | null>;
  header: number;
  footer: number;
  /** The page is in front and has settled. */
  ready: boolean;
  /** Runs a scroll of the list that its own following must not undo. */
  moveList: (go: () => Promise<unknown> | undefined) => void;
}) {
  const reduced = useReducedMotion();
  const card = useRef<View>(null);
  const title = useRef<View>(null);
  const bringUp = useSummonedCard(threadId) === request.owner.id && ready;
  const show = useCallback(async () => {
    const scroller = list.current;
    if (!bringUp || !card.current || !scroller) return;
    const [at, page] = await Promise.all([measure(card.current), measure(scroller.getNativeScrollRef() as unknown as View)]);
    // Not laid out yet: `onLayout` tries again.
    if (!at.height || !page.height || !takeReveal(threadId)) return;
    const { scroll } = scroller.getState();
    const offset = revealOffset({ top: scroll + at.y - page.y, height: at.height }, { scroll, height: page.height, header, footer });
    if (offset !== null) moveList(() => scroller.scrollToOffset({ offset, animated: !reduced }));
    if (title.current) AccessibilityInfo.sendAccessibilityEvent(title.current, "focus");
  }, [bringUp, threadId, list, header, footer, moveList, reduced]);
  useEffect(() => {
    if (!bringUp) return;
    const frame = requestAnimationFrame(() => void show());
    return () => cancelAnimationFrame(frame);
  }, [bringUp, show]);
  return (
    <View ref={card} onLayout={() => void show()}>
      <DelegatedRequest request={request} titleRef={title} />
    </View>
  );
}
