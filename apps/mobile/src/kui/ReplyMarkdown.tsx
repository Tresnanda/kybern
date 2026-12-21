// A reply's Markdown with its ```ui fences drawn as blocks. Text with no fence is plain `Markdown`, unchanged.
import { memo, useMemo } from "react";
import { View } from "react-native";
import { Markdown } from "../ui/Markdown";
import { hasUiFence, splitUiFences } from "./fence";
import { UiBlock } from "./UiBlock";

export const ReplyMarkdown = memo(function ReplyMarkdown({
  text,
  messageId,
  threadId,
  complete,
  active,
}: {
  text: string;
  /** The message's id: with the fence's index it keys the block's session, so it survives the row settling. */
  messageId: string;
  threadId: string;
  /** The message settled: a fence still open counts as closed. */
  complete: boolean;
  active: boolean;
}) {
  const segments = useMemo(() => (hasUiFence(text) ? splitUiFences(text) : null), [text]);
  if (!segments) return <Markdown chat text={text} />;
  return (
    <View style={{ gap: 10 }}>
      {segments.map((segment, i) =>
        segment.kind === "text" ? (
          <Markdown key={`text:${i}`} chat text={segment.text} />
        ) : (
          <UiBlock
            key={`ui:${segment.index}`}
            source={segment.source}
            complete={segment.complete || complete}
            cacheKey={`${messageId}:${segment.index}`}
            threadId={threadId}
            active={active}
          />
        ),
      )}
    </View>
  );
});
