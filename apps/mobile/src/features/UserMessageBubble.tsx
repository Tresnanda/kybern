import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, { useAnimatedRef } from "react-native-reanimated";
import {
  measureSendView,
  useSendTransition,
} from "../components/liquid/SendTransition";
import {
  matchesSend,
  sendPartKey,
  type SendRect,
} from "../state/sendTransition";
import type { Block } from "../state/transcript";
import { useTextScale, useTheme } from "../ui/theme";
import { Icon, T, Tap } from "../ui/primitives";
import { ContextMenu, type MenuItem } from "../ui/ActionMenu";
import { showToast } from "../ui/Toast";
import { groupInlineParts, inlineTextRuns } from "../state/inlineMessage";
import { createNote } from "../state/notes";
import { errorText, getState, useThreadValue } from "../state/runtime";
import { editPending, retryPending, usePendingSend } from "../state/pendingSends";
import { machineName } from "../state/outbox";
import { harnessWaitLabel, waitingLabel } from "../../../../packages/kybern-client/src/pendingSends";
import { readerParts, replyDetails, type ReplyDetails } from "../../../../packages/kybern-client/src/userInput";
import { AuthedImage } from "../ui/AuthedImage";
import { Lightbox } from "./Lightbox";
import { LongPressArea } from "./LongPressArea";
import { MessagePart, imageSource } from "./MessagePart";
import { Text } from "../ui/Text";
import { InlineToken } from "../ui/InlineToken";

type Part = Extract<Block, { kind: "user" }>["message"]["parts"][number];

/**
 * An image drawn as its own tile above the bubble (the September layout): inline
 * data, an image attachment, or a large image the daemon moved to its asset store
 * (`media`, #298), which used to fall into the text bubble as a small picture.
 */
const isImagePart = (part: Part) =>
  part.type === "image" ||
  (part.type === "media" && part.media.mime.startsWith("image/")) ||
  (part.type === "attachment" && part.media_type.startsWith("image/"));

/** The message as text: its words and mentions, in order. */
const messageText = (parts: readonly Part[]) =>
  inlineTextRuns(parts.filter((part) => part.type !== "image" && part.type !== "attachment" && part.type !== "media")).map((run) => run.text).join("");

/** Long-press on your own message: Copy and Save to note. */
function bubbleMenu(text: string, threadId: string): MenuItem[] {
  if (!text.trim()) return [];
  return [
    { title: "Copy", icon: "doc.on.doc", onPress: () => void Clipboard.setStringAsync(text).then(() => showToast("Copied")) },
    {
      title: "Save to note",
      icon: "doc.badge.plus",
      onPress: () => {
        const projectId = getState().threads.find((thread) => thread.id === threadId)?.project_id ?? null;
        void createNote({ projectId, body: text })
          .then((note) => showToast("Saved to a new note", { title: "Open", label: "Open note", onPress: () => router.push({ pathname: "/note", params: { id: note.id } }) }))
          .catch((e) => showToast(errorText(e, "save the note")));
      },
    },
  ];
}

/** The message that waits for a sandbox which couldn't start, by its id. */
export const NotStarted = createContext<string | null>(null);

export function UserMessageBubble({
  block,
  threadId,
  provisional,
}: {
  block: Extract<Block, { kind: "user" }>;
  threadId: string;
  /** Home's stand-in while a new thread opens: the thread's bubble takes the landing over. */
  provisional?: boolean;
}) {
  const notStarted = useContext(NotStarted) === block.id;
  const { colors } = useTheme();
  const { height, width, fontScale } = useWindowDimensions();
  const { textScale } = useTextScale();
  const [viewing, setViewing] = useState<number | null>(null);
  const textSurface = useRef<View>(null);
  const { flight, outgoing, land } = useSendTransition();
  // A follow-up that failed (or waits for its machine) keeps its bubble with what to do next.
  const failed = usePendingSend(threadId, block.id);
  // A send the computer holds while its agent updates: "Waiting for Claude Code to finish updating…".
  const harnessWait = useThreadValue(threadId, (state) => harnessWaitLabel(state.harnessWaits, block.id));
  const pending =
    outgoing?.key === block.id && outgoing.threadId === threadId
      ? outgoing
      : null;
  const localUris = useRef(new Map<number, string>());
  if (pending)
    pending.message.parts.forEach((part, index) => {
      const uri = pending.sources[sendPartKey(part, index)]?.uri;
      if (uri) localUris.current.set(index, uri);
    });
  const bubble = useAnimatedRef<View>();
  const parts = useRef(new Map<string, View>());
  const matching =
    !!flight && matchesSend(flight, threadId, block.id, block.message);
  const measure = useCallback(async () => {
    if (!matching || !flight) return;
    // Land once; the thread's own bubble may still take over from Home's stand-in.
    if (flight.destination && (provisional || !flight.destination.provisional)) return;
    // Measure the complete destination together. Serial bridge round trips
    // sampled different keyboard frames and left the source waiting in midair.
    const entries = [...parts.current];
    const [bounds, surface, ...rects] = await Promise.all([
      measureSendView(bubble.current),
      measureSendView(textSurface.current),
      ...entries.map(([, view]) => measureSendView(view)),
    ]);
    if (!bounds || bounds.y + bounds.height <= 0 || bounds.y >= height) return;
    const measured: Record<string, SendRect> = {};
    rects.forEach((rect, index) => {
      if (rect) measured[entries[index]![0]] = rect;
    });
    land(flight.id, {
      bubble: bounds,
      surface: surface ?? undefined,
      parts: measured,
      bubbleRef: bubble,
      provisional,
    });
  }, [matching, flight, height, land, provisional]);
  useEffect(() => {
    if (!matching) return;
    void measure();
  }, [matching, measure]);
  // A block's reply reads as its label ("Chose valibot"); the provider's copy carries the rest.
  const shown = useMemo(() => readerParts(block.message.parts), [block.message.parts]);
  const details = useMemo(() => replyDetails(block.message.parts), [block.message.parts]);
  const images = shown
    .map((part, index) => ({ part, index }))
    .filter(({ part }) => isImagePart(part));
  const body = shown
    .map((part, index) => ({ part, index }))
    .filter(({ index }) => !images.some((image) => image.index === index));
  const tileSize = Math.min(220, (width - 48) * 0.72);
  const register = (index: number, view: View | null) => {
    const part = matching
      ? flight?.message.parts[index]
      : block.message.parts[index];
    if (!part) return;
    const key = sendPartKey(part, index);
    if (view) parts.current.set(key, view);
    else parts.current.delete(key);
  };
  return (
    <>
      <Animated.View
        ref={bubble}
        collapsable={false}
        onLayout={() => {
          void measure();
        }}
        style={{
          alignSelf: "flex-end",
          maxWidth: "94%",
          width: images.length > 1 ? "100%" : undefined,
          marginTop: 22,
          marginBottom: 24,
          gap: 8,
          opacity: matching ? 0 : 1,
        }}
      >
        {images.length > 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={images.length > 1}
            accessibilityLabel={
              images.length > 1
                ? `${images.length} attached images. Swipe horizontally to browse`
                : undefined
            }
            style={{ alignSelf: "flex-end", maxWidth: "100%" }}
            contentContainerStyle={{ gap: 10 }}
          >
            {images.map(({ part, index }) => (
              <Tap
                key={index}
                label={`Open image ${images.findIndex((image) => image.index === index) + 1} of ${images.length}`}
                onPress={() => setViewing(index)}
                static
                style={{ width: tileSize, height: tileSize }}
              >
                <View
                  collapsable={false}
                  ref={(view) => register(index, view)}
                  style={{
                    width: tileSize,
                    height: tileSize,
                    borderRadius: 24,
                    borderCurve: "continuous",
                    overflow: "hidden",
                    backgroundColor: colors.raised,
                  }}
                >
                  {/* Authed: an image on another machine needs the daemon's token (Android drops headers). */}
                  <AuthedImage
                    source={imageSource(part, localUris.current.get(index), { threadId })}
                    fadeDuration={0}
                    resizeMode="cover"
                    style={{ width: "100%", height: "100%" }}
                  />
                </View>
              </Tap>
            ))}
          </ScrollView>
        )}
        {body.length > 0 && (
          <ContextMenu items={bubbleMenu(messageText(shown), threadId)} title="Your message" surface="transparent" radius={22} style={{ alignSelf: "flex-end", maxWidth: "100%" }}>
            {({ onLongPress }) => (
          <LongPressArea onLongPress={onLongPress} hint="Long-press for Copy and Save to note">
          <View
            ref={textSurface}
            collapsable={false}
            style={{
              alignSelf: "flex-end",
              maxWidth: "100%",
              borderRadius: 22,
              borderBottomEndRadius: 7,
              paddingHorizontal: 18,
              paddingVertical: 12,
              backgroundColor: colors.raised,
              gap: 8,
            }}
          >
            {groupInlineParts(body).map(({ inline, entries }) => (
              <View
                key={entries[0]!.index}
                collapsable={false}
                ref={(view) => {
                  for (const { index } of entries) register(index, view);
                }}
              >
                {inline ? (
                  <T key={`${fontScale}:${textScale}`} selectable>
                    {inlineTextRuns(entries.map(({ part }) => part), { attachments: images.length > 0 || shown.some((part) => part.type === "attachment") }).map(
                      (run, index) =>
                        run.highlighted ? (
                          <InlineToken key={index} text={run.text} part={run.part} />
                        ) : (
                          <Text key={index}>{run.text}</Text>
                        ),
                    )}
                  </T>
                ) : (
                  <MessagePart
                    part={entries[0]!.part}
                    localUri={localUris.current.get(entries[0]!.index)}
                    owner={{ threadId }}
                  />
                )}
              </View>
            ))}
            {details && <SentDetails details={details} />}
          </View>
          </LongPressArea>
            )}
          </ContextMenu>
        )}
        {failed?.state === "failed" && (
          <View style={{ alignItems: "flex-end", gap: 2 }} accessibilityLiveRegion="polite">
            <T variant="caption" tone="negative" style={{ textAlign: "right" }}>
              {failed.error ?? "Couldn't send your message. Check the connection and try again."}
            </T>
            <View style={{ flexDirection: "row", gap: 4 }}>
              <Tap label="Edit message" onPress={() => editPending(failed)} style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}>
                <T variant="label" tone="secondary">Edit</T>
              </Tap>
              <Tap label="Try sending again" onPress={() => void retryPending(failed)} style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}>
                <T variant="label">Try again</T>
              </Tap>
            </View>
          </View>
        )}
        {!notStarted && (failed?.state === "waiting" || failed?.state === "sending") && (
          <T
            variant="caption"
            tone="muted"
            accessibilityLiveRegion="polite"
            style={{ position: "absolute", right: 0, bottom: -23 }}
          >
            {failed.state === "waiting" ? waitingLabel(machineName(failed.machineId)) : (harnessWait ?? "Sending…")}
          </T>
        )}
        {notStarted && failed?.state !== "failed" && (
          <T variant="caption" tone="muted" style={{ position: "absolute", right: 0, bottom: -23 }}>
            Not started
          </T>
        )}
        {!notStarted && !failed && pending && !pending.receipt && !matching && (
          <T
            variant="caption"
            tone="muted"
            accessibilityLiveRegion="polite"
            style={{ position: "absolute", right: 0, bottom: -23 }}
          >
            {harnessWait ?? "Sending…"}
          </T>
        )}
      </Animated.View>
      {viewing !== null && (
        <Lightbox
          source={imageSource(block.message.parts[viewing]!, localUris.current.get(viewing), { threadId })}
          label="Attached image"
          onClose={() => setViewing(null)}
        />
      )}
    </>
  );
}

/** What a block's reply told the agent beyond its label: the block wrote it, so the reader can read it in full. */
function SentDetails({ details }: { details: ReplyDetails }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Tap static label={open ? "Hide what was sent" : "Show what was sent"} expanded={open} onPress={() => setOpen(!open)} style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 44, marginVertical: -8 }}>
        <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }}>
          {open ? "Hide what was sent" : "Show what was sent"}
        </T>
        <Icon name={open ? "chevron.up" : "chevron.down"} size={12} color={colors.secondary} />
      </Tap>
      {open && details.text !== undefined && (
        <T variant="subhead" tone="secondary" selectable>
          {details.text}
        </T>
      )}
      {open && details.value !== undefined && (
        <T variant="code" tone="secondary" selectable>
          {details.value}
        </T>
      )}
    </View>
  );
}
