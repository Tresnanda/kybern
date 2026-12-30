import {
  buildStructuredTextParts,
  convertTypedSlashSkills,
  nextAttachmentLabel,
  partToken,
  structuredSegments,
  type AttachmentReference,
} from "../../../../packages/kybern-client/src/composerTokens";
import { threadReferenceLabel } from "../../../../packages/kybern-client/src/threadReferences";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { ComposerCamera } from "./ComposerCamera";
import { withAttachments } from "../state/capabilities";
import { InlineToken } from "../ui/InlineToken";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Image,
  Keyboard,
  Platform,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import {
  clearContext,
  setDraft,
  useContextParts,
  useDraft,
} from "../state/draft";
import {
  type ContentPart,
  type Thread,
  type SkillInfo,
  type UserMessage,
} from "../state/protocol";
import {
  composerTrigger,
  replaceComposerTrigger,
  insertComposerPart,
} from "../state/capabilities";
import { inlineTokenSources, isInlinePart } from "../state/inlineMessage";
import { ComposerSuggestions } from "./ComposerSuggestions";
import { ComposerControls } from "./ComposerControls";
import {
  loadThread,
  problemFor,
  rpc,
  supportsSessionClear,
  useThreadValue,
} from "../state/runtime";
import type { ErrorValue } from "../ui/Problem";
import { uploadAsset, type RequestOwner } from "../state/machineRequests";
import { useMachineTarget } from "../state/machineTarget";
import { useLists } from "../state/useLists";
import { providerDisplayName } from "../state/protocol";
import {
  ErrorBanner,
  Icon,
  styles,
  T,
  Tap,
} from "../ui/primitives";
import { GrowingSurface, type Panel } from "../components/liquid/GrowingSurface";
import { GlassCircleButton } from "../ui/glass";
import { GLASS_HIDDEN } from "../ui/glass/mode";
import { useGlass } from "../ui/glass/useGlass";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { radius, useTextScale, useTheme, useType } from "../ui/theme";
import type { ThreadState } from "../state/transcript";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  LinearTransition,
  interpolate,
  useAnimatedStyle,
  useAnimatedRef,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import {
  measureSendView,
  type SendAnchor,
  useSendTransition,
} from "../components/liquid/SendTransition";
import {
  sendPartKey,
  type SendRect,
  type SendReceipt,
  type SendSource,
} from "../state/sendTransition";
import { imageSource } from "./MessagePart";
import {
  MorphingMenu,
  type MenuOrigin,
} from "../components/liquid/MorphingMenu";
import { Text, TextInput } from "../ui/Text";

const COMPOSER_REFLOW = LinearTransition.springify()
  .duration(300)
  .dampingRatio(0.8);
const ATTACH_ENTER = FadeIn.duration(140);
/** The card's corners: concentric with the 32 pt controls inside its 6 pt padding. */
const COMPOSER_RADIUS = 26;
const ATTACH_EXIT = FadeOut.duration(120);
const selectCommands = (state: ThreadState) => state.providerCommands;

/** "Reply to Claude…": the agent's short name. */
const agentName = (kind: Thread["provider"]["kind"]) => providerDisplayName(kind).replace(/ Code$/, "");

/**
 * Space under the floating composer card at rest: the card ends 8 pt above the
 * home indicator (which sits in the bottom ~13 pt of the safe area), as in
 * Synara, so it rests close to the bottom. Without a home indicator, 12 pt.
 */
const INDICATOR_ZONE = 13;
const ABOVE_INDICATOR = 8;
export function useComposerBottomGap() {
  const insets = useSafeAreaInsets();
  return insets.bottom > 0 ? Math.max(ABOVE_INDICATOR, insets.bottom - INDICATOR_ZONE + ABOVE_INDICATOR) : 12;
}
/** Space under the card while the keyboard is up: the card rides 8 pt above it. */
const KEYBOARD_GAP = 8;

/** The space under the floating composer card at rest. Its height never animates, so a measured footer stays still. */
const PLUS_SIZE = 34;
const PLUS_ICON = 17;

/** The composer's "+" as drawn by GlassCircleButton's well, redrawn by its menu while it morphs. */
function PlusWell() {
  const { colors } = useTheme();
  const glass = useGlass();
  return (
    <View
      style={{
        width: PLUS_SIZE,
        height: PLUS_SIZE,
        borderRadius: PLUS_SIZE / 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: glass.tokens.well,
      }}
    >
      <Icon name="plus" size={PLUS_ICON} color={colors.ink} />
    </View>
  );
}

export function ComposerBottomSpace() {
  return <View style={{ height: useComposerBottomGap() }} />;
}

/**
 * For a screen whose whole column rides the keyboard (Home's
 * KeyboardAvoidingView): the offset that ends the composer card 8 pt above the
 * keyboard instead of a home indicator's height above it. One mechanism, so the
 * content above the dock shrinks by exactly what the dock moves.
 */
export function useComposerKeyboardOffset() {
  return -Math.max(0, useComposerBottomGap() - KEYBOARD_GAP);
}

/**
 * Keyboard settle for the composer's dock (the footer that holds the card): as
 * the keyboard rises, the dock slides down by the home-indicator gap, so the
 * card ends 8 pt above the keyboard instead of a home indicator's height above
 * it. Frame by frame on the UI thread (react-native-keyboard-controller), as a
 * transform, so nothing re-lays out or re-renders while the keyboard moves.
 */
export function useKeyboardSettle() {
  const rest = useComposerBottomGap();
  const keyboard = useReanimatedKeyboardAnimation();
  return useAnimatedStyle(() => ({
    transform: [
      { translateY: interpolate(keyboard.progress.get(), [0, 1], [0, Math.max(0, rest - KEYBOARD_GAP)], "clamp") },
    ],
  }));
}

function contextLabel(part: ContentPart) {
  if (part.type === "thread_reference") return threadReferenceLabel(part);
  if (part.type === "mention") return part.display_name || part.name;
  if (part.type === "skill" || part.type === "attachment") return part.name;
  if (part.type === "file_mention") return part.path;
  return "Attachment";
}

export const Composer = memo(function Composer({
  thread,
  onSend,
  onSteer,
  onStop,
  answering = false,
  onType,
  disabled,
  prompt,
  promptAttachments,
  onPromptConsumed,
  placeholder: placeholderOverride,
  context,
  focusKey,
  panel,
  onFoldPanel,
}: {
  thread?: Thread | null;
  onSend: (message: UserMessage) => Promise<SendReceipt | void>;
  onSteer?: (message: UserMessage) => Promise<SendReceipt | void>;
  onStop?: () => void;
  /** An agent waits in the transcript: words sent now are its answer (`onSend` decides), not a follow-up. */
  answering?: boolean;
  /** The reader is writing. */
  onType?: () => void;
  disabled?: boolean;
  prompt?: string;
  /** Attachments that come back with `prompt` (editing a message that was not sent). */
  promptAttachments?: ContentPart[];
  onPromptConsumed?: () => void;
  /** Replaces the context placeholder (a finished subagent says so). */
  placeholder?: string;
  /** One quiet line above the input: where a new thread runs (Home's `ComposerContextLine`). */
  context?: ReactNode;
  /** Focuses the input each time it changes (Home's project cards). */
  focusKey?: number;
  /** What the card grows into while something has to be answered first. The draft stays under it. */
  panel?: Panel | null;
  onFoldPanel?: () => void;
}) {
  const { colors } = useTheme();
  const type = useType();
  const { textScale } = useTextScale();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const reduced = useReducedMotion();
  const sendTransition = useSendTransition();
  const inputBounds = useAnimatedRef<View>();
  const attachmentViews = useRef(new Map<string, View>());
  const attachmentUris = useRef(new Map<string, string>());
  const inputContentHeight = useRef(22);
  const sendLock = useRef(false);
  const [departed, setDeparted] = useState(false);
  // The send this composer launched, while its flight is in the air: the card
  // keeps the height it had (so the rows above don't drop onto the lifting
  // text) and shows no placeholder under it.
  // Once the bubble it flies to exists, that height eases to the card's own over the flight's 280 ms, on the flight's
  // curve: the rows above settle while the text rises (the flight follows them), never after it lands.
  const [launched, setLaunched] = useState<{ id: number; height: number } | null>(null);
  const flying = !!launched && sendTransition.flight?.id === launched.id;
  const landing = flying && !!sendTransition.flight?.destination;
  const reserved = useSharedValue(0);
  useEffect(() => {
    if (launched && sendTransition.flight?.id !== launched.id) setLaunched(null);
  }, [launched, sendTransition.flight?.id]);
  useEffect(() => {
    if (!flying) reserved.set(0);
    else if (landing) reserved.set(withTiming(0, { duration: 280, easing: Easing.bezier(0.23, 1, 0.32, 1) }));
    else reserved.set(launched!.height);
  }, [flying, landing, launched, reserved]);
  const reservedStyle = useAnimatedStyle(() => ({ minHeight: reserved.get() }));
  const modeButton = useRef<View>(null);
  const [modeOrigin, setModeOrigin] = useState<SendRect | null>(null);
  const [modeOpen, setModeOpen] = useState(false);
  const recoil = useSharedValue(1);
  const composerMotion = useAnimatedStyle(() => ({
    transform: [{ scale: recoil.get() }],
  }));
  const addButton = useAnimatedRef<View>();
  const composerBounds = useRef<View>(null);
  const attachmentScroll = useRef<ScrollView>(null);
  const [cameraOrigin, setCameraOrigin] = useState<SendRect | null>(null);
  const [landingAsset, setLandingAsset] = useState<string | null>(null);
  const pendingLanding = useRef<{
    key: string;
    resolve: (rect: SendRect | null) => void;
  } | null>(null);
  const finishCamera = useCallback(() => {
    setCameraOrigin(null);
    setLandingAsset(null);
  }, []);
  useEffect(
    () => () => {
      pendingLanding.current?.resolve(null);
      pendingLanding.current = null;
    },
    [],
  );
  async function openCamera() {
    Keyboard.dismiss();
    const rect = await measureSendView(composerBounds.current);
    if (rect) setCameraOrigin(rect);
  }
  async function landPhoto(uri: string): Promise<SendRect | null> {
    const part = await uploadAttachment({
      uri,
      name: `Photo-${Date.now()}.jpg`,
      mimeType: "image/jpeg",
    });
    attachmentUris.current.set(part.asset_id, uri);
    setLandingAsset(part.asset_id);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingLanding.current = null;
        resolve(null);
      }, 1000);
      pendingLanding.current = {
        key: sendPartKey(part, 0),
        resolve: (rect) => {
          clearTimeout(timer);
          resolve(rect);
        },
      };
      setAttachments((previous) => [...previous, part]);
    });
  }
  function measureLanding() {
    const pending = pendingLanding.current;
    if (!pending) return;
    void measureSendView(attachmentViews.current.get(pending.key) ?? null).then(
      (rect) => {
        if (!rect || pendingLanding.current !== pending) return;
        pendingLanding.current = null;
        pending.resolve(rect);
      },
    );
  }
  const [addOrigin, setAddOrigin] = useState<MenuOrigin | null>(null);
  // The menu has shrunk back into the "+": it shows again under the menu's last frames.
  const [addReturned, setAddReturned] = useState(false);
  const afterAddClose = useRef<(() => void) | null>(null);
  const finishAddClose = useCallback(() => {
    setAddOrigin(null);
    const action = afterAddClose.current;
    afterAddClose.current = null;
    action?.();
  }, []);
  // Android runs the choice at once and lets the menu dissolve over it, so a
  // picker or page never waits for the close. The camera grows out of the "+"
  // button, so it waits for the menu to return there; iOS waits for every
  // choice, because UIKit can't present while the menu's Modal is up.
  function chooseAddAction(action: () => void, afterClose = false) {
    if (afterAddClose.current || !adding) return;
    setAdding(false);
    if (Platform.OS === "android" && !afterClose) action();
    else afterAddClose.current = action;
  }
  const draft = useDraft();
  // Attachments are uploaded to the machine that will own the thread: the thread's own, or the one
  // the new chat is sent to (a send queued for an offline machine uploads to the member it queues on).
  const { projects } = useLists();
  const machineTarget = useMachineTarget(
    thread ? undefined : projects.find((p) => p.id === draft.projectId),
  );
  const uploadOwner: RequestOwner = thread
    ? { threadId: thread.id }
    : machineTarget.chosen
      ? { machineId: machineTarget.chosen.machineId }
      : {};
  const [text, setText] = useState("");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [requestedSelection, setRequestedSelection] = useState<{
    start: number;
    end: number;
  }>();
  const moveCaret = useCallback((caret: number) => {
    const next = { start: caret, end: caret };
    setSelection(next);
    setRequestedSelection(next);
  }, []);
  const [dismissed, setDismissed] = useState("");
  const commands = useThreadValue(thread?.id ?? "", selectCommands);
  const trigger = composerTrigger(text, selection);
  const triggerKey = trigger
    ? `${trigger.start}:${trigger.marker}:${trigger.query}`
    : "";
  const [adding, setAdding] = useState(false);
  const [attachments, setAttachments] = useState<ContentPart[]>([]);
  const [selectedParts, setSelectedParts] = useState<ContentPart[]>([]);
  const [skillCatalog, setSkillCatalog] = useState<SkillInfo[]>([]);
  const tokenSources = useMemo(
    () => inlineTokenSources(selectedParts),
    [selectedParts],
  );
  // Each attachment keeps the label it got when it was added (`@image1`, `@file1`), as on the desktop, so removing
  // one never renames another the text already mentions.
  const attachmentLabels = useRef(new Map<string, string>());
  const attachmentRefs = useMemo<AttachmentReference[]>(() => {
    const labels = attachmentLabels.current;
    const present = new Set<string>();
    const refs: AttachmentReference[] = [];
    for (const part of attachments) {
      if (part.type !== "attachment") continue;
      present.add(part.asset_id);
      let label = labels.get(part.asset_id);
      if (!label) {
        label = nextAttachmentLabel(part.media_type, labels.values());
        labels.set(part.asset_id, label);
      }
      refs.push({ token: `@${label}`, part });
    }
    for (const id of [...labels.keys()]) if (!present.has(id)) labels.delete(id);
    return refs;
  }, [attachments]);
  const segments = useMemo(
    () =>
      structuredSegments(text, tokenSources.mentions, [
        ...skillCatalog,
        ...tokenSources.skills,
      ], [], attachmentRefs),
    [text, tokenSources, skillCatalog, attachmentRefs],
  );
  const inputScrollY = useSharedValue(0);
  const highlightMotion = useAnimatedStyle(() => ({
    transform: [{ translateY: -inputScrollY.get() }],
  }));
  const androidHighlight =
    Platform.OS === "android" &&
    segments.some((segment) => segment.kind === "token");
  // Android keeps a native editor; styling uses a separate paint layer.
  // Paint its inline styling in a scroll-synchronized, noninteractive layer.
  // The width of `@` and `$` at the composer's type size, measured off screen: Android's paint layer draws a token's
  // glyph in exactly that room.
  const [markerWidths, setMarkerWidths] = useState<{ "@"?: number; "$"?: number }>({});
  const measureMarker = (marker: "@" | "$") => (event: { nativeEvent: { lines: { width: number }[] } }) => {
    const width = event.nativeEvent.lines[0]?.width;
    if (width && width !== markerWidths[marker]) setMarkerWidths((previous) => ({ ...previous, [marker]: width }));
  };
  // Tokens are accent text, no tinted block. Android's paint layer also draws each token's glyph over its invisible
  // `@`/`$`; an iOS text field can't hold a view inside its text, so there they are coloured text alone.
  const highlightedText = (
    <Text key={`${fontScale}:${textScale}`} style={type.body}>
      {segments.map((segment, index) =>
        segment.kind === "token" && Platform.OS === "android" ? (
          <InlineToken key={index} text={segment.text} part={segment.part} markerWidth={markerWidths[segment.text[0] === "$" ? "$" : "@"]} />
        ) : (
          <Text key={index} style={{ color: segment.kind === "token" ? colors.accent : colors.ink }}>
            {segment.text}
          </Text>
        ),
      )}
    </Text>
  );
  const replaceTrigger = useRef(false);
  const contextParts = useContextParts(thread?.id ?? "new");
  useEffect(() => {
    if (!contextParts.length) return;
    setAttachments((prev) => [
      ...prev,
      ...contextParts.filter((part) => !isInlinePart(part)),
    ]);
    const inline = contextParts.filter(isInlinePart);
    setSelectedParts((prev) => [
      ...prev,
      ...inline.filter((part) => partToken(part) !== null),
    ]);
    let next = { text, caret: selection.end };
    for (const [index, part] of inline.entries()) {
      next = insertComposerPart(
        next.text,
        index === 0 ? selection : { start: next.caret, end: next.caret },
        part,
        index === 0 && replaceTrigger.current,
      );
    }
    if (inline.length) {
      setText(next.text);
      moveCaret(next.caret);
    }
    replaceTrigger.current = false;
    clearContext(thread?.id ?? "new");
  }, [contextParts, thread?.id, text, selection, moveCaret]);
  const [busy, setBusy] = useState(false);
  const [promptMode, setPromptMode] = useState<"queue" | "steer">("queue");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<ErrorValue>("");
  const input = useRef<TextInput>(null);
  const lastPrompt = useRef("");
  useEffect(() => {
    if (prompt && prompt !== lastPrompt.current) {
      lastPrompt.current = prompt;
      setText(prompt);
      input.current?.focus();
    }
  }, [prompt]);
  useEffect(() => {
    if (focusKey) input.current?.focus();
  }, [focusKey]);
  const lastPromptAttachments = useRef<ContentPart[] | undefined>(undefined);
  useEffect(() => {
    if (promptAttachments?.length && promptAttachments !== lastPromptAttachments.current) {
      lastPromptAttachments.current = promptAttachments;
      setAttachments(promptAttachments);
    }
  }, [promptAttachments]);
  const running =
    thread?.status === "running" || thread?.status === "awaiting-approval";
  // With something attached it goes as a message, so it is a follow-up again.
  const answers = answering && running && !attachments.length;
  const steering = running && !answering && !!onSteer && promptMode === "steer";
  async function send() {
    if (
      sendLock.current ||
      disabled ||
      busy ||
      uploading ||
      (!text.trim() && !attachments.length)
    )
      return;
    sendLock.current = true;
    setBusy(true);
    setDeparted(false);
    setError("");
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const sentText = text;
    const sentAttachments = attachments;
    const sentRefs = attachmentRefs;
    const visualMessage: UserMessage = {
      parts: [
        ...withAttachments(
        sentAttachments,
        convertTypedSlashSkills(
          buildStructuredTextParts(sentText, tokenSources.mentions, [
            ...skillCatalog,
            ...tokenSources.skills,
          ], [], sentRefs),
          skillCatalog,
        ),
      ),
      ],
    };
    // `$skill`, `@mention` and a typed `/skill` all need the computer's skill list.
    const structured = /(?:^|\s)[$@/]/.test(sentText);
    let outgoingId: number | undefined;
    try {
      const sources: Record<string, SendSource> = {};
      let anchor: SendAnchor | undefined;
      if (!reduced && !structured) {
        await Promise.all([
          measureSendView(inputBounds.current).then((rect) => {
            if (rect) anchor = { ref: inputBounds, rect };
            if (rect && sentText.trim())
              sources.text = {
                rect: {
                  x: rect.x + 9,
                  y: rect.y + 8,
                  width: rect.width - 18,
                  height: Math.max(
                    22,
                    Math.min(rect.height - 16, inputContentHeight.current),
                  ),
                },
              };
          }),
          ...visualMessage.parts.map(async (part, index) => {
            if (part.type === "text") return;
            const key = sendPartKey(part, index);
            const rect = await measureSendView(
              attachmentViews.current.get(key) ?? null,
            );
            if (rect)
              sources[key] = {
                rect,
                uri:
                  part.type === "attachment"
                    ? attachmentUris.current.get(part.asset_id)
                    : undefined,
              };
          }),
        ]);
      }
      if (!running) {
        outgoingId = sendTransition.begin(
          thread?.id,
          thread?.last_seq ?? 0,
          visualMessage,
          sources,
          anchor,
        );
        if (anchor) setLaunched({ id: outgoingId, height: anchor.rect.height });
        // Snapshot first, then clear. The overlay owns the outgoing content
        // while the destination mounts and the keyboard begins closing.
        setDeparted(true);
        setText("");
        setAttachments([]);
        // The flight dismisses the keyboard when its destination is ready,
        // so detachment and keyboard movement begin together.
        if (!reduced)
          recoil.set(
            withSequence(
              withSpring(0.985, { duration: 100, dampingRatio: 1 }),
              withSpring(1, { duration: 300, dampingRatio: 0.8 }),
            ),
          );
      }
      const skillItems = structured
        ? (
            await rpc("skills.list", {
              project_id: thread?.project_id ?? draft.projectId,
              provider: thread?.provider.kind ?? draft.provider,
              instance: thread?.provider.instance ?? draft.instance,
            })
          ).skills
        : [];
      const message: UserMessage = {
        parts: [
          ...withAttachments(
            sentAttachments,
            convertTypedSlashSkills(
              buildStructuredTextParts(sentText, tokenSources.mentions, [
                ...skillItems,
                ...tokenSources.skills,
              ], [], sentRefs),
              skillItems,
            ),
          ),
        ],
      };
      const receipt = await (steering ? onSteer! : onSend)(message);
      if (outgoingId !== undefined) {
        if (receipt) sendTransition.confirm(outgoingId, receipt, message);
        else sendTransition.cancel(outgoingId);
      } else {
        if (receipt) sendTransition.start(receipt, message, sources);
        setText("");
        setAttachments([]);
      }
      setSelectedParts([]);
      attachmentUris.current.clear();
      lastPrompt.current = "";
      onPromptConsumed?.();
    } catch (e) {
      if (outgoingId !== undefined) {
        sendTransition.cancel(outgoingId);
        setText(sentText);
        setAttachments(sentAttachments);
        moveCaret(sentText.length);
      }
      setError(problemFor(e, { action: answers ? "send your answer" : "send your message", note: answers ? "Your answer is still here." : "Your message is still here." }, { params: thread ? { thread_id: thread.id } : { project_id: draft.projectId } }));
    } finally {
      sendLock.current = false;
      setDeparted(false);
      setBusy(false);
    }
  }
  async function uploadAttachment(asset: {
    uri: string;
    name: string;
    mimeType?: string;
    size?: number;
  }): Promise<Extract<ContentPart, { type: "attachment" }>> {
    const file = new File(asset.uri);
    if ((asset.size ?? file.size ?? 0) > 25 * 1024 * 1024)
      throw new Error("Choose a file smaller than 25 MB.");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const result = await uploadAsset(
        file,
        { name: asset.name, mimeType: asset.mimeType, signal: controller.signal },
        uploadOwner,
      );
      return {
        type: "attachment",
        asset_id: result.id,
        name: result.name,
        media_type: result.media_type,
        size: result.size,
      };
    } catch (e) {
      if (controller.signal.aborted)
        throw new Error(
          "Upload timed out. Check your connection and try again.",
        );
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  }
  async function attach(photos = false) {
    try {
      const picked = photos
        ? await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ["images"],
            allowsMultipleSelection: true,
            quality: 1,
          })
        : await DocumentPicker.getDocumentAsync({
            multiple: true,
            copyToCacheDirectory: true,
          });
      if (picked.canceled) return;
      setUploading(true);
      setError("");
      for (const asset of picked.assets) {
        const part = await uploadAttachment({
          uri: asset.uri,
          name:
            "name" in asset
              ? asset.name
              : (asset.fileName ?? `Photo-${Date.now()}.jpg`),
          mimeType: asset.mimeType,
          size:
            "size" in asset
              ? asset.size
              : "fileSize" in asset
                ? asset.fileSize
                : undefined,
        });
        attachmentUris.current.set(part.asset_id, asset.uri);
        setAttachments((previous) => [...previous, part]);
      }
    } catch (e) {
      setError(problemFor(e, "attach that file", { params: thread ? { thread_id: thread.id } : { project_id: draft.projectId } }));
    } finally {
      setUploading(false);
    }
  }
  /** Running, nothing typed: the send circle is the red Stop. */
  const stopping = running && !!onStop && !text.trim() && !attachments.length;
  function openCapabilities(category = "Skills", fromTrigger = false) {
    replaceTrigger.current = fromTrigger;
    setAdding(false);
    router.push({
      pathname: "/capabilities",
      params: { ...(thread ? { threadId: thread.id } : {}), category },
    });
  }
  // `/clear` needs a daemon with `session.clear.v1` on the thread's machine.
  const canClear = !!thread && !thread.subagent && supportsSessionClear(thread.id);
  const canCompact =
    !!thread?.provider_session_id &&
    ["codex", "pi", "omp", "opencode", "cursor", "claude-code"].includes(thread.provider.kind);
  const actions = [
    { name: "resume", description: "Continue a saved session" },
    { name: "sessions", description: "Browse saved sessions" },
    { name: "attach", description: "Attach files or images" },
    { name: "settings", description: "Open settings" },
    ...(thread
      ? [
          { name: "new", description: "Start a new thread in this project" },
          { name: "activity", description: "Show agents and background tasks" },
          { name: "files", description: "Browse project files" },
          { name: "terminal", description: "Open this thread’s terminal" },
          { name: "changes", description: "Review changes" },
          ...(running
            ? [{ name: "stop", description: "Interrupt the running turn" }]
            : [
                {
                  name: "reconnect",
                  description:
                    "Release the idle agent; resume on your next message",
                },
              ]),
          ...(canCompact && !running
            ? [
                {
                  name: "compact",
                  description: "Compact context and keep the conversation",
                },
              ]
            : []),
          ...(canClear && !running
            ? [{ name: "clear", description: "Start a fresh agent session; the transcript stays" }]
            : []),
        ]
      : []),
  ];
  function runAction(name: string) {
    if (trigger) {
      const next = replaceComposerTrigger(text, trigger);
      setText(next.text);
      moveCaret(next.caret);
    }
    if (name === "attach") {
      void attach();
      return;
    }
    if (name === "settings") {
      router.push("/settings");
      return;
    }
    if (name === "resume" || name === "sessions") {
      router.push("/sessions");
      return;
    }
    if (!thread) return;
    if (name === "new") {
      setDraft({ projectId: thread.project_id });
      router.dismissTo("/");
      return;
    }
    if (name === "activity") {
      router.push({ pathname: "/tasks", params: { threadId: thread.id } });
      return;
    }
    if (name === "stop") {
      onStop?.();
      return;
    }
    if (name === "clear") {
      void rpc("threads.session.clear", { thread_id: thread.id })
        .then(() => loadThread(thread.id))
        .catch((e) => setError(problemFor(e, "start a new session", { params: { thread_id: thread.id } })));
      return;
    }
    if (name === "compact" || name === "reconnect") {
      void rpc(name === "compact" ? "threads.compact" : "threads.release", {
        thread_id: thread.id,
      })
        .then(() => loadThread(thread.id))
        .catch((e) => setError(problemFor(e, name === "compact" ? "compact the conversation" : "release the session", { params: { thread_id: thread.id } })));
      return;
    }
    router.push({
      pathname: "/workspace",
      params: {
        threadId: thread.id,
        tab:
          name === "files"
            ? "Files"
            : name === "terminal"
              ? "Terminal"
              : "Changes",
      },
    });
  }
  return (
    <View
      style={{
        paddingHorizontal: 12,
        paddingTop: 8,
        width: "100%",
        maxWidth: 760,
        alignSelf: "center",
        gap: 6,
      }}
    >
      <ErrorBanner error={error} />
      {cameraOrigin && (
        <ComposerCamera
          origin={cameraOrigin}
          onAttach={landPhoto}
          onClosed={finishCamera}
        />
      )}
      {addOrigin && (
        <MorphingMenu
          origin={addOrigin}
          anchorRef={addButton}
          open={adding}
          // A FAB morph, like the thread's "…": the "+" becomes the menu's
          // surface and the menu shrinks back into it (the button hides meanwhile).
          placement="auto"
          preferredWidth={224}
          sourceIcon={null}
          source={<View style={{ alignItems: "center" }}><PlusWell /></View>}
          bare
          closingMotion="attachment"
          dismissLabel="Dismiss attachment menu"
          onClose={() => setAdding(false)}
          onClosed={finishAddClose}
          onReturned={() => setAddReturned(true)}
        >
          {(
            [
              {
                label: "Camera",
                icon: "camera",
                action: () => {
                  void openCamera();
                },
              },
              {
                label: "Photos",
                icon: "photo",
                action: () => {
                  void attach(true);
                },
              },
              {
                label: "Files",
                icon: "paperclip",
                action: () => {
                  void attach();
                },
              },
              {
                label: "Skills and plugins",
                icon: "puzzlepiece.extension",
                action: () => openCapabilities("Skills"),
              },
              {
                label: "Project files",
                icon: "folder",
                action: () =>
                  router.push({
                    pathname: "/workspace",
                    params: thread
                      ? { threadId: thread.id, tab: "Files" }
                      : { projectId: draft.projectId, tab: "Files" },
                  }),
              },
              ...(thread
                ? [
                    {
                      label: "Terminal",
                      icon: "terminal",
                      action: () =>
                        router.push({
                          pathname: "/workspace",
                          params: { threadId: thread.id, tab: "Terminal" },
                        }),
                    } as const,
                  ]
                : []),
              {
                label: "Conversation",
                icon: "text.bubble",
                action: () =>
                  router.push({
                    pathname: "/thread-picker",
                    params: thread
                      ? { threadId: thread.id, projectId: thread.project_id }
                      : { projectId: draft.projectId },
                  }),
              },
            ] as const
          ).map((item) => (
            <Tap
              key={item.label}
              label={item.label}
              onPress={() => chooseAddAction(item.action, item.label === "Camera")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "flex-start",
                gap: 16,
                minHeight: 48,
                paddingVertical: 10,
                paddingHorizontal: 14,
                borderRadius: 22,
              }}
            >
              <Icon name={item.icon} size={20} />
              <T variant="label" style={{ flexShrink: 1, fontWeight: "400" }}>
                {item.label}
              </T>
            </Tap>
          ))}
        </MorphingMenu>
      )}
      {modeOrigin && (
        <MorphingMenu
          origin={modeOrigin}
          open={modeOpen}
          placement="above"
          sourceIcon="chevron.down"
          dismissLabel="Close send options"
          onClose={() => setModeOpen(false)}
          onClosed={() => setModeOrigin(null)}
        >
          {(onSteer ? (["queue", "steer"] as const) : (["queue"] as const)).map(
            (mode) => (
              <Tap
                key={mode}
                label={mode === "queue" ? "Queue follow-up" : "Steer now"}
                selected={promptMode === mode}
                onPress={() => {
                  setPromptMode(mode);
                  setModeOpen(false);
                }}
                style={[
                  styles.line,
                  {
                    gap: 12,
                    paddingHorizontal: 14,
                    paddingVertical: 10,
                    minHeight: 48,
                  },
                ]}
              >
                <T variant="label" style={{ flex: 1 }}>
                  {mode === "queue" ? "Queue follow-up" : "Steer now"}
                </T>
                {promptMode === mode && <Icon name="checkmark" size={16} />}
              </Tap>
            ),
          )}
          {onStop && (
            <Tap
              label="Stop agent"
              onPress={() => {
                setModeOpen(false);
                onStop();
              }}
              style={[
                styles.line,
                { gap: 12, paddingHorizontal: 14, minHeight: 48 },
              ]}
            >
              <Icon name="stop.fill" size={16} />
              <T variant="label">Stop agent</T>
            </Tap>
          )}
        </MorphingMenu>
      )}
      {trigger && triggerKey !== dismissed && !disabled && (
        <ComposerSuggestions
          trigger={trigger}
          projectId={thread?.project_id ?? draft.projectId}
          provider={thread?.provider.kind ?? draft.provider}
          instance={thread?.provider.instance ?? draft.instance}
          threadId={thread?.id}
          commands={(commands ?? []).filter(
            (c) => c.name !== "compact" || !canCompact || (thread.provider.kind === "omp" && !!c.subcommands?.length),
          )}
          actions={actions}
          attachments={attachmentRefs}
          onAction={runAction}
          onCatalog={setSkillCatalog}
          onDismiss={() => setDismissed(triggerKey)}
          onPick={(part) => {
            const next = insertComposerPart(text, selection, part);
            setText(next.text);
            moveCaret(next.caret);
            if (partToken(part) !== null)
              setSelectedParts((previous) => [...previous, part]);
            else if (part.type !== "text")
              setAttachments((previous) => [...previous, part]);
            input.current?.focus();
          }}
        />
      )}

      {/* The floating glass card (ui/glass): Liquid Glass on iOS 26, blur on
          older iOS, an opaque surface on Android. Controls inside use the
          `well` fill, never a second glass layer. */}
      <Animated.View ref={composerBounds} collapsable={false} style={composerMotion}>
      <GrowingSurface panel={panel} onFold={onFoldPanel} radius={COMPOSER_RADIUS} panelRadius={radius.xl} style={{ padding: 6 }}>
        {context}
        {attachments.length > 0 && (
          <View>
            <ScrollView
              ref={attachmentScroll}
              onContentSizeChange={() => {
                if (pendingLanding.current) {
                  attachmentScroll.current?.scrollToEnd({ animated: false });
                  requestAnimationFrame(() =>
                    requestAnimationFrame(measureLanding),
                  );
                }
              }}
              keyboardShouldPersistTaps="always"
              style={{ maxHeight: 160, flexGrow: 0 }}
              contentContainerStyle={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 8,
                padding: 4,
              }}
            >
              {attachments.map((part, index) => {
                const key = sendPartKey(part, index);
                const source = imageSource(
                  part,
                  part.type === "attachment"
                    ? attachmentUris.current.get(part.asset_id)
                    : undefined,
                );
                return (
                  <Animated.View
                    key={key}
                    style={{
                      opacity:
                        part.type === "attachment" &&
                        part.asset_id === landingAsset
                          ? 0
                          : 1,
                    }}
                    layout={
                      reduced || landingAsset || busy
                        ? undefined
                        : COMPOSER_REFLOW
                    }
                    entering={landingAsset ? undefined : ATTACH_ENTER}
                    exiting={busy ? undefined : ATTACH_EXIT}
                  >
                    <Tap
                      label={`Remove ${contextLabel(part)}`}
                      disabled={busy}
                      onPress={() => {
                        setAttachments((previous) =>
                          previous.filter((_, i) => i !== index),
                        );
                      }}
                      style={{
                        borderRadius: 16,
                        backgroundColor: colors.raised,
                        overflow: "hidden",
                      }}
                    >
                      <View
                        collapsable={false}
                        ref={(view) => {
                          if (view) attachmentViews.current.set(key, view);
                          else attachmentViews.current.delete(key);
                        }}
                        style={
                          source
                            ? { width: 72, height: 72 }
                            : {
                                ...styles.line,
                                paddingLeft: 12,
                                paddingRight: 28,
                                maxWidth: Math.min(300, windowWidth - 72),
                              }
                        }
                      >
                        {source ? (
                          <Image
                            source={source}
                            accessibilityLabel={contextLabel(part)}
                            style={{
                              width: 72,
                              height: 72,
                              borderRadius: 16,
                            }}
                            resizeMode="cover"
                          />
                        ) : (
                          <>
                            <Icon
                              name={
                                part.type === "thread_reference"
                                  ? "text.bubble"
                                  : part.type === "skill"
                                  ? "book"
                                  : part.type === "file_mention"
                                    ? "doc.text"
                                    : "paperclip"
                              }
                              size={14}
                            />
                            <T
                              variant="caption"
                              numberOfLines={1}
                              style={{ flexShrink: 1 }}
                            >
                              {contextLabel(part)}
                            </T>
                          </>
                        )}
                      </View>
                      <View
                        pointerEvents="none"
                        style={
                          source
                            ? {
                                position: "absolute",
                                right: 3,
                                top: 3,
                                borderRadius: 12,
                                padding: 5,
                                backgroundColor: colors.surface,
                              }
                            : { position: "absolute", right: 3, top: 3 }
                        }
                      >
                        <Icon name="xmark" size={11} />
                      </View>
                    </Tap>
                  </Animated.View>
                );
              })}
            </ScrollView>
          </View>
        )}

        <Animated.View
          ref={inputBounds}
          collapsable={false}
          style={[{ overflow: "hidden" }, reservedStyle]}
        >
          <TextInput
            underlineColorAndroid="transparent"
            ref={input}
            accessibilityLabel={answers ? "Your answer" : running ? "Follow-up message" : "Message"}
            placeholder={
              flying || (departed && sendTransition.flight)
                ? ""
                : (placeholderOverride ??
                  (steering
                    ? "Guide the current turn…"
                    : running
                      ? "Ask for follow-up changes…"
                      : thread
                        ? `Reply to ${agentName(thread.provider.kind)}…`
                        : "Ask Kybern to build something…"))
            }
            placeholderTextColor={colors.muted}
            value={Platform.OS === "android" ? text : undefined}
            selection={requestedSelection}
            onScroll={(event) =>
              inputScrollY.set(event.nativeEvent.contentOffset.y)
            }
            onChangeText={(value) => {
              if (sendLock.current) return;
              setRequestedSelection(undefined);
              setText(value);
              onType?.();
              setDismissed("");
            }}
            onSelectionChange={(event) => {
              const next = event.nativeEvent.selection;
              setSelection(next);
              if (
                next.start === requestedSelection?.start &&
                next.end === requestedSelection.end
              )
                setRequestedSelection(undefined);
            }}
            onContentSizeChange={(event) => {
              inputContentHeight.current = Math.max(
                22,
                event.nativeEvent.contentSize.height - 16,
              );
            }}
            multiline
            editable={!departed}
            selectionColor={colors.accent}
            style={[
              type.body,
              {
                // Android reads a colour of exactly 0 ("transparent") as unset and draws the default black, which
                // showed around the token glyphs; one step of alpha is invisible and taken as a colour.
                color: androidHighlight ? "rgba(0,0,0,0.004)" : colors.ink,
                textAlignVertical: "top",
                minHeight: 44,
                maxHeight: 180,
                paddingHorizontal: 9,
                paddingTop: 8,
                paddingBottom: 8,
              },
            ]}
          >
            {Platform.OS === "android" ? undefined : highlightedText}
          </TextInput>
          {Platform.OS === "android" &&
            (["@", "$"] as const).map((marker) => (
              <Text
                key={`${marker}:${fontScale}:${textScale}`}
                onTextLayout={measureMarker(marker)}
                pointerEvents="none"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={[type.body, { position: "absolute", opacity: 0, left: 0, top: 0 }]}
              >
                {marker}
              </Text>
            ))}
          {androidHighlight && (
            <Animated.View
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[
                {
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  paddingHorizontal: 9,
                  paddingVertical: 8,
                },
                highlightMotion,
              ]}
            >
              {highlightedText}
            </Animated.View>
          )}
        </Animated.View>
        <ComposerControls
          thread={thread}
          disabled={disabled}
          leading={
            <Animated.View ref={addButton} collapsable={false}>
              {/* While its menu is up, the menu draws the "+"; it shows again once the menu is home (`onReturned`). */}
              <View style={addOrigin && !addReturned ? GLASS_HIDDEN : undefined}>
                <GlassCircleButton
                  variant="well"
                  size={PLUS_SIZE}
                  iconSize={PLUS_ICON}
                  name="plus"
                  expanded={adding}
                  label={adding ? "Close attachment menu" : "Add to message"}
                  onPress={() => {
                    if (adding) {
                      setAdding(false);
                      return;
                    }
                    void measureSendView(addButton.current).then((rect) => {
                      if (rect) {
                        setAddReturned(false);
                        setAddOrigin(rect);
                        setAdding(true);
                      }
                    });
                  }}
                  disabled={disabled || uploading || busy}
                />
              </View>
            </Animated.View>
          }
          trailing={
            <View style={[styles.line, { gap: 0 }]}>
              {running && !answers && (
                <View ref={modeButton} collapsable={false}>
                  <Tap
                    label={`${steering ? "Steer now" : "Queue follow-up"}. Change send mode`}
                    disabled={busy}
                    onPress={() => {
                      void measureSendView(modeButton.current).then((rect) => {
                        if (rect) {
                          setModeOrigin(rect);
                          setModeOpen(true);
                        }
                      });
                    }}
                    style={{ width: 44, alignItems: "center" }}
                  >
                    <Icon
                      name={
                        steering ? "arrow.up.right" : "arrow.turn.down.right"
                      }
                      size={18}
                      color={colors.secondary}
                    />
                  </Tap>
                </View>
              )}
              <GlassCircleButton
                size={34}
                iconSize={16}
                variant={stopping ? "negative" : "prominent"}
                name={
                  stopping
                    ? "stop.fill"
                    : running && !steering && !answers
                      ? "arrow.turn.down.right"
                      : "arrow.up"
                }
                label={
                  stopping
                    ? "Stop agent"
                    : answers
                      ? "Send answer"
                      : steering
                      ? "Steer now"
                      : running
                        ? "Queue follow-up"
                        : "Send message"
                }
                onPress={() => {
                  if (stopping) onStop!();
                  else void send();
                }}
                disabled={
                  disabled ||
                  busy ||
                  uploading ||
                  (!text.trim() && !attachments.length && !(running && onStop))
                }
              />
            </View>
          }
        />
      </GrowingSurface>
      </Animated.View>
      {(uploading || (busy && running)) && (
        <T variant="caption" tone="secondary">
          {uploading
            ? "Attaching files…"
            : steering
              ? "Steering…"
              : answers
                ? "Sending your answer…"
                : running
                ? "Queueing follow-up…"
                : "Sending…"}
        </T>
      )}
    </View>
  );
});
