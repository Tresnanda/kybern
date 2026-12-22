// A reply's Markdown with its ```ui fences drawn as blocks. Text with no fence is plain `Markdown`, unchanged.
import { memo, useMemo } from "react";
import { View } from "react-native";
import { Markdown } from "../ui/Markdown";
import { hasUiFence, splitUiFences } from "../../../../packages/kybern-client/src/ui/fence.ts";
import { UiBlock } from "./UiBlock";

export const ReplyMarkdown = memo(function ReplyMarkdown({
  text,
  messageKey,
  threadId,
  complete,
  active,
}: {
  text: string;
  /** The message (`uiMessageKey`): with the fence's index it names the block, for its session and for its answers. */
  messageKey: string;
  threadId: string;
  /** The message settled: a fence still open counts as closed. */
  complete: boolean;
  active: boolean;
}) {
  const segments = useMemo(() => (hasUiFence(text) ? splitUiFences(text) : null), [text]);
  if (!segments) return <Markdown chat text={text} />;
  return (
    <View style={{ gap: 16 }}>
      {segments.map((segment, i) =>
        segment.kind === "text" ? (
          <Markdown key={`text:${i}`} chat text={segment.text} />
        ) : (
          <UiBlock
            key={`ui:${segment.index}`}
            source={segment.source}
            complete={segment.complete || complete}
            settled={complete}
            messageKey={messageKey}
            fence={segment.index}
            threadId={threadId}
            active={active}
          />
        ),
      )}
    </View>
  );
});
