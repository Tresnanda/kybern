// A reply as text to take out of the app (copy, share, notes) or to preview in a thread row: prose as written, each ```ui
// block as the words it shows, never its source (`readableReply`). A block that is warm says what is on screen now (the
// servings the reader chose); any other runs once, unseen, in its own realm, and its written words stand in if it cannot.
import type { UiBlockState } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { hasUiFence, splitUiFences } from "../../../../packages/kybern-client/src/ui/fence.ts";
import { uiBlockKey } from "../../../../packages/kybern-client/src/ui/replies.ts";
import { readableReply, uiPlainText } from "../../../../packages/kybern-client/src/ui/text.ts";
import { uiSandboxAvailable } from "../../modules/kybern-ui-sandbox";
import { createMobileUiSession } from "./engine";
import { peekUiSession } from "./sessions";

const WAIT_MS = 1000;
const textOf = (state: UiBlockState) => (state.status === "ready" ? uiPlainText(state.nodes) : null);

function runOnce(source: string): Promise<string | null> {
  const session = createMobileUiSession({ act() {}, environment: () => ({ dark: false, reducedMotion: true, width: 360 }) });
  return new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), WAIT_MS);
    session.subscribe((state) => {
      if (state.status === "streaming") return;
      clearTimeout(timer);
      resolve(textOf(state));
    });
    session.update(source, true);
  }).finally(() => session.dispose());
}

/** `messageKey` (`uiMessageKey`) finds the blocks that are already on screen. Text without a block comes back as it is. */
export async function replyPlainText(markdown: string, messageKey?: string): Promise<string> {
  if (!hasUiFence(markdown)) return markdown;
  const texts = new Map<number, string | null>();
  await Promise.all(
    splitUiFences(markdown).map(async (part) => {
      if (part.kind !== "ui") return;
      const warm = messageKey ? peekUiSession(uiBlockKey(messageKey, part.index))?.state() : undefined;
      texts.set(part.index, (warm && textOf(warm)) ?? (uiSandboxAvailable ? await runOnce(part.source).catch(() => null) : null));
    }),
  );
  return readableReply(markdown, (_source, index) => texts.get(index));
}
