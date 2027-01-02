// An agent's inline visual (`kybern_html_publish`). On screen it is live: the page runs in place in a
// WebView on a one-time frame ticket (`threads.visuals.frame`), served with the daemon's sandbox
// policy; no credentials enter the page. At most four are live at once (`visualLive.ts`); the rest,
// and one still loading, show the daemon's picture of the page (`threads.visuals.snapshot`, drawn in
// this app's theme at the column width). The frame fits the page up to INLINE_MAX_HEIGHT, a taller
// page scrolls inside it, and Expand opens it full screen (`app/visual.tsx`).
// A visual that asks (`await_answer`) gets the answer bar: the page drafts a value, the reader sends
// it or skips. The receipt line stays under an answered visual.
import { useViewabilityAmount } from "@legendapp/list/react-native";
import { router, useFocusEffect } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Linking, Platform, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import {
  visualFrameHeight,
  visualLink,
  visualThemeFragment,
  type VisualTheme,
} from "../../../../packages/kybern-client/src/visuals";
import {
  ANSWER_COPY,
  answerAction,
  answerHint,
  answerKind,
  answerReceipt,
  answerTitle,
  draftLabel,
  visualAnswerInput,
} from "../../../../packages/kybern-client/src/visualAnswer";
import type { ApprovalRequest, HtmlSnapshotResult, JsonValue } from "../state/protocol";
import { useOverConnect } from "../state/connectBlock";
import { errorText, rpc, useThreadConnection, useThreadValue } from "../state/runtime";
import { machineSource, openMachinePage, ownerClient, type OwnedPage } from "../state/machineRequests";
import type { Block, ThreadState } from "../state/transcript";
import { haptics } from "../ui/haptics";
import { Button, ErrorBanner, Icon, IconButton, T } from "../ui/primitives";
import { MONO, space, useTheme, type Colors } from "../ui/theme";
import { agentFor, respondApproval } from "./RequestCards";
import { AuthedImage } from "../ui/AuthedImage";
import { inlineFrame, liveSlot } from "./visualLive";

export type VisualBlock = Extract<Block, { kind: "visual" }>;
export type VisualDraft = { value: JsonValue; label: string };

/** The page's CSS variables in this app's palette, as the daemon's own default theme names them. */
export function visualTheme(colors: Colors, dark: boolean): VisualTheme {
  const charts = dark
    ? ["#339cff", "#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"]
    : ["#0169cc", "#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"];
  return {
    appearance: dark ? "dark" : "light",
    variables: {
      "--background": "transparent",
      "--foreground": colors.ink,
      "--muted-foreground": colors.secondary,
      "--border": colors.line,
      "--card": colors.surface,
      "--primary": colors.accent,
      "--accent": colors.accent,
      ...Object.fromEntries(charts.map((color, i) => [`--chart-${i + 1}`, color])),
      "--font-sans": "-apple-system, system-ui, Roboto, sans-serif",
      "--font-mono": `${MONO}, ui-monospace, Menlo, monospace`,
    },
  };
}

const visualLock = (block: VisualBlock) => (block.answer ? { state: block.answer.status, answer: block.answer.answer ?? null } : null);

/** A fresh frame ticket and the page URL for it, with the theme and the answered state in its fragment. */
export async function openVisualPage(threadId: string, block: VisualBlock, theme: VisualTheme): Promise<OwnedPage> {
  const { ticket } = await rpc("threads.visuals.frame", { thread_id: threadId, visual_id: block.id });
  const lock = visualLock(block);
  const fragment = `${visualThemeFragment(theme)}${lock ? `&kybern-lock=${encodeURIComponent(JSON.stringify(lock))}` : ""}`;
  const page = await openMachinePage(`/visual-frame/${encodeURIComponent(ticket)}`, { threadId });
  return { ...page, url: `${page.url}${fragment}` };
}

// Pictures already drawn this session, by visual, width and appearance: a remount never asks again.
const pictures = new Map<string, HtmlSnapshotResult>();
// Page heights measured live, by visual and width: a visual that goes live again opens at its size.
const measured = new Map<string, number>();
const remember = <V,>(map: Map<string, V>, key: string, value: V) => {
  map.set(key, value);
  if (map.size > 48) map.delete(map.keys().next().value!);
};

/** Forward the page's posts to the app: in a WebView the page is the top window, so `parent` is ours. */
const BRIDGE = `(function(){try{var post=function(d){try{window.ReactNativeWebView.postMessage(JSON.stringify(d))}catch(_){}};window.parent={postMessage:post};}catch(_){}})();true;`;
// The daemon's page keeps its root from scrolling (its desktop frame always fits it). Here a page
// taller than its frame, or one shown full screen, scrolls itself.
const ROOT_SCROLLS = `(function(){var s=document.createElement("style");s.textContent="html{overflow-y:auto!important}";(document.head||document.documentElement).appendChild(s);})();true;`;
// react-native-webview on Fabric leaves an unset rate at 0, which UIKit clamps to "fast"; Android crashes on the string.
const DECELERATION = Platform.OS === "ios" ? ("normal" as const) : undefined;

export type VisualMessage =
  | { kind: "size"; height: number }
  | { kind: "draft"; draft: VisualDraft | null };

/**
 * The page in a WebView. Inline it fits its frame and leaves drags to the transcript, unless it is
 * taller than the frame: then it scrolls itself, and Android's nested scrolling hands vertical drags
 * back at its edges (with the WebView patch in `patches/`). Full screen it scrolls like a page.
 */
export function VisualWebView({
  uri,
  full,
  scrolls = false,
  title,
  onMessage,
  onLoadEnd,
  onFailed,
}: {
  uri: string;
  full: boolean;
  scrolls?: boolean;
  title: string;
  onMessage: (message: VisualMessage) => void;
  onLoadEnd?: () => void;
  onFailed?: () => void;
}) {
  const base = uri.split("#")[0]!;
  const nested = !full;
  const handle = (event: WebViewMessageEvent) => {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (data.kind === "kybern-visual-size") {
      if (typeof data.height === "number" && Number.isFinite(data.height) && data.height > 0) onMessage({ kind: "size", height: data.height });
    } else if (data.kind === "kybern-visual-draft") {
      if (data.value === null || data.value === undefined) onMessage({ kind: "draft", draft: null });
      else {
        const value = data.value as JsonValue;
        onMessage({ kind: "draft", draft: { value, label: draftLabel(value, typeof data.label === "string" ? data.label : null) } });
      }
    } else if (data.kind === "kybern-visual-link") {
      const url = visualLink(data.url);
      if (url) void Linking.openURL(url).catch(() => {});
    }
  };
  return (
    <WebView
      source={{ uri }}
      accessibilityLabel={title}
      originWhitelist={["*"]}
      injectedJavaScriptBeforeContentLoaded={BRIDGE}
      injectedJavaScript={ROOT_SCROLLS}
      onMessage={handle}
      javaScriptEnabled
      domStorageEnabled={false}
      incognito
      allowsLinkPreview={false}
      setSupportMultipleWindows={false}
      allowsInlineMediaPlayback
      scrollEnabled={!nested || scrolls}
      nestedScrollEnabled={nested && scrolls}
      bounces={!nested}
      overScrollMode={nested ? "never" : "always"}
      showsVerticalScrollIndicator={!nested || scrolls}
      showsHorizontalScrollIndicator={!nested}
      contentInsetAdjustmentBehavior={nested ? "never" : "automatic"}
      decelerationRate={DECELERATION}
      onShouldStartLoadWithRequest={(request) => {
        if (request.url.startsWith(base) || request.url === "about:blank") return true;
        const url = visualLink(request.url);
        if (url) void Linking.openURL(url).catch(() => {});
        return false;
      }}
      onLoadEnd={onLoadEnd}
      onError={onFailed}
      onHttpError={onFailed}
      style={{ flex: 1, backgroundColor: "transparent" }}
      containerStyle={{ backgroundColor: "transparent" }}
    />
  );
}

export function useVisualAnswerApproval(threadId: string, visualId: string) {
  const select = useCallback(
    (snapshot: ThreadState) =>
      snapshot.pendingApprovals.find((approval) => visualAnswerInput(approval)?.visual_id === visualId) ?? null,
    [visualId],
  );
  return useThreadValue(threadId, select);
}

let instances = 0;

export const InlineVisual = memo(function InlineVisual({ block, threadId }: { block: VisualBlock; threadId: string }) {
  const { colors, dark } = useTheme();
  // Everything about a visual is on the machine that owns its thread.
  const reachable = !!ownerClient({ threadId });
  const machine = useThreadConnection(threadId);
  // A web view can't load a page over Kybern Connect: its picture stands for it.
  const overConnect = useOverConnect(machine.machineId);
  const opens = reachable && !overConnect;
  const [width, setWidth] = useState(0);
  const [picture, setPicture] = useState<HtmlSnapshotResult | null>(null);
  const [pictureFailed, setPictureFailed] = useState(false);
  const [live, setLive] = useState(false);
  const [page, setPage] = useState<OwnedPage | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<VisualDraft | null>(null);
  const approval = useVisualAnswerApproval(threadId, block.id);
  const theme = useMemo(() => visualTheme(colors, dark), [colors, dark]);
  const key = `${threadId}:${block.id}:${Math.round(width)}:${theme.appearance}:${block.answer?.status ?? ""}`;
  const sizeKey = `${threadId}:${block.id}:${Math.round(width)}`;
  const [content, setContent] = useState<number | null>(null);
  useEffect(() => setContent(measured.get(sizeKey) ?? null), [sizeKey]);

  // The claim to be live: how much of the row is on screen while this screen is in front.
  const slot = useMemo(() => liveSlot(`${block.id}:${++instances}`, setLive), [block.id]);
  useEffect(() => () => slot.release(), [slot]);
  const shown = useRef({ size: 0, focused: true });
  useViewabilityAmount(
    useCallback(
      (token) => {
        shown.current.size = token.isViewable ? token.sizeVisible : 0;
        slot.update(shown.current.focused && opens && !failed ? shown.current.size : 0);
      },
      [slot, opens, failed],
    ),
  );
  useFocusEffect(
    useCallback(() => {
      shown.current.focused = true;
      slot.update(opens && !failed ? shown.current.size : 0);
      return () => {
        shown.current.focused = false;
        slot.update(0);
        slot.pin(false);
      };
    }, [slot, opens, failed]),
  );

  useEffect(() => {
    if (!width) return;
    const known = pictures.get(key);
    if (known) {
      setPicture(known);
      return;
    }
    let alive = true;
    setPictureFailed(false);
    const lock = visualLock(block);
    rpc("threads.visuals.snapshot", {
      thread_id: threadId,
      visual_id: block.id,
      width: Math.round(width),
      theme: theme as unknown as JsonValue,
      ...(lock ? { lock: lock as unknown as JsonValue } : {}),
    })
      .then((result) => {
        remember(pictures, key, result);
        if (alive) setPicture(result);
      })
      .catch(() => {
        if (alive) setPictureFailed(true);
      });
    return () => {
      alive = false;
    };
    // The answered state is part of `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, width, threadId, block.id, theme]);

  // Live: take a fresh ticket and open the page; not live: close it. A new theme or answer reopens it.
  const lockKey = block.answer?.status ?? "";
  useEffect(() => {
    if (!live) return;
    let alive = true;
    let opened: OwnedPage | null = null;
    setError("");
    openVisualPage(threadId, block, theme)
      .then((next) => {
        if (!alive) return next.close();
        opened = next;
        setPage(next);
      })
      .catch((e) => {
        if (!alive) return;
        setError(errorText(e, "open the visual"));
        setFailed(true);
      });
    return () => {
      alive = false;
      opened?.close();
      setPage(null);
      setLoaded(false);
    };
    // `block` changes identity with every projection; its answered state is `lockKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, threadId, block.id, theme, lockKey]);

  const onMessage = useCallback(
    (message: VisualMessage) => {
      if (message.kind === "size") {
        const next = Math.ceil(message.height);
        remember(measured, sizeKey, next);
        setContent((current) => (current === next ? current : next));
      } else {
        setDraft(message.draft);
        if (message.draft) haptics.select();
      }
    },
    [sizeKey],
  );

  const retry = () => {
    setFailed(false);
    setError("");
    slot.pin(true);
  };

  const estimate = picture ? picture.height : width ? visualFrameHeight(block.visual, width) : 160;
  const frame = inlineFrame(content ?? estimate);
  const restHeight = picture ? (picture.clamped ? picture.clamp : picture.height) : width ? visualFrameHeight(block.visual, width) : 160;
  const height = page ? frame.height : restHeight;
  const pictureSource = picture
    ? machineSource(
        `/threads/${encodeURIComponent(threadId)}/visuals/${encodeURIComponent(block.id)}/snapshot/${picture.key}${picture.clamped ? "-fade" : ""}.png`,
        { threadId },
      )
    : undefined;
  const pictureHeight = picture ? (picture.clamped ? picture.clamp : picture.height) : 0;
  return (
    <View style={{ gap: space.sm }}>
      <View
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        style={{ height, borderRadius: 16, overflow: "hidden", backgroundColor: colors.surface }}
      >
        {page && (
          <VisualWebView
            uri={page.url}
            full={false}
            scrolls={frame.scrolls}
            title={block.visual.title}
            onMessage={onMessage}
            onLoadEnd={() => setLoaded(true)}
            onFailed={() => {
              setError("The visual didn't load. Try again.");
              setFailed(true);
            }}
          />
        )}
        {(!page || !loaded) &&
          (pictureSource ? (
            // The picture stands in until the page has drawn: drawn at its own size, never stretched.
            <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, right: 0, height: pictureHeight }}>
              <AuthedImage
                source={pictureSource}
                accessibilityIgnoresInvertColors
                fadeDuration={0}
                resizeMode="contain"
                style={{ width: "100%", height: pictureHeight }}
              />
            </View>
          ) : (
            <View
              pointerEvents="none"
              style={{ position: "absolute", inset: 0, alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.lg }}
            >
              <Icon name="viewfinder" size={22} color={colors.secondary} />
              {pictureFailed && !reachable && (
                <T variant="footnote" tone="secondary" style={{ textAlign: "center" }}>
                  Reconnect this machine to show the visual
                </T>
              )}
            </View>
          ))}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flex: 1 }}>
          {block.visual.title}
        </T>
        <IconButton
          name="arrow.up.left.and.arrow.down.right"
          label={`Expand ${block.visual.title}`}
          size={16}
          color={colors.secondary}
          disabled={!opens}
          onPress={() => router.push({ pathname: "/visual", params: { threadId, visualId: block.id } })}
        />
      </View>
      <ErrorBanner error={error} onRetry={failed && reachable ? retry : undefined} />
      {overConnect && approval && (
        <T variant="footnote" tone="secondary">
          To answer here, join the same Wi-Fi as {machine.name}, or use Tailscale on both.
        </T>
      )}
      {approval && <AnswerBar approval={approval} draft={draft} live={!!page && loaded} onOpen={() => slot.pin(true)} />}
      {block.answer && <Receipt block={block} threadId={threadId} />}
    </View>
  );
});

export function Receipt({ block, threadId }: { block: VisualBlock; threadId: string }) {
  const { colors } = useTheme();
  const kind = answerKind(block.visual.ask?.schema ?? null);
  const done = block.answer!.status === "answered" || block.answer!.status === "replied";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 28 }}>
      <Icon name={done ? "checkmark.circle" : "clock"} size={14} color={done ? colors.positive : colors.muted} />
      <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
        {answerReceipt(block.answer!, kind, agentFor(threadId))}
      </T>
    </View>
  );
}

/** "Claude is waiting for your choice": the drafted value, then Skip and Send it. */
export function AnswerBar({
  approval,
  draft,
  live,
  onOpen,
}: {
  approval: ApprovalRequest;
  draft: { value: JsonValue; label: string } | null;
  live: boolean;
  onOpen: () => void;
}) {
  const input = visualAnswerInput(approval)!;
  const kind = answerKind(input.schema ?? null);
  const [busy, setBusy] = useState<"" | "send" | "skip">("");
  const [error, setError] = useState("");
  const agent = agentFor(approval.thread_id);
  const sent = useRef(false);
  const respond = async (skip: boolean) => {
    if (sent.current) return;
    setBusy(skip ? "skip" : "send");
    setError("");
    try {
      sent.current = true;
      await respondApproval(
        approval,
        skip ? { decision: "deny" } : { decision: "submit", response: { answer: draft!.value, label: draft!.label } },
      );
      if (!skip) haptics.success();
    } catch (e) {
      sent.current = false;
      setError(errorText(e, "send your answer"));
      setBusy("");
    }
  };
  return (
    <View style={{ gap: space.sm }} accessibilityLiveRegion="polite">
      <T variant="subhead">{answerTitle(kind, agent)}</T>
      <T variant="footnote" tone="secondary">
        {live ? answerHint(kind, draft?.label ?? null).replace(" Press ↵ to send it.", "") : "Open the visual to choose."}
      </T>
      <ErrorBanner error={error} />
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <Button disabled={!!busy} busy={busy === "skip"} onPress={() => void respond(true)}>
            {ANSWER_COPY.skip}
          </Button>
        </View>
        <View style={{ flex: 1 }}>
          {live ? (
            <Button role="prominent" busy={busy === "send"} disabled={!draft || !!busy} onPress={() => void respond(false)}>
              {answerAction(kind, draft?.label ?? null)}
            </Button>
          ) : (
            <Button role="prominent" onPress={onOpen}>
              Open to choose
            </Button>
          )}
        </View>
      </View>
    </View>
  );
}
