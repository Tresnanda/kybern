import { fileTooBig } from "../../../../packages/kybern-client/src/connect/errors";
import { ReplyLinkIcon } from "./ReplyLinkIcon";
import * as Clipboard from "expo-clipboard";
import { createContext, memo, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { router } from "expo-router";
import { chatLink, kybernRef, splitKybernRefs, type KybernRef } from "../../../../packages/kybern-client/src/chatLinks";
import { ChatFileContext } from "../state/chatFileContext";
import { Alert } from "./Alert";
import { Linking, ScrollView, View, type ViewStyle } from "react-native";
import { threadImageSource } from "../state/machineRequests";
import { Lightbox } from "../features/Lightbox";
import { Icon, IconButton, T, Tap, styles } from "./primitives";
import {
  imagePlaceholderText,
  isRemoteImage,
  localImagePath,
  splitImages,
  tableCells,
  tableColumnWidths,
  type MarkdownImage,
} from "./markdownModel";
import { MONO, radius, useTextScale, useTheme } from "./theme";
import { scaleFont, scaleLine } from "./textScale";
import { MermaidBlock } from "./Mermaid";
import { taskLinkId } from "../state/tasksModel";
import { TaskRef } from "./TaskRef";
import { NoteRef } from "./NoteRef";
import { AuthedImage } from "./AuthedImage";
import { diffRuns, isDiffLanguage } from "../../../../packages/kybern-client/src/diffFence";
import { Text } from "./Text";

export function openLink(url: string) {
  if (/^(https?:|mailto:)/i.test(url))
    void Linking.openURL(url).catch(() => {});
}
/** In a chat message a task reference also reads its title and notices when it is deleted. */
const ChatRefs = createContext(false);

function RefChip({ reference, label, checklist }: { reference: KybernRef; label: string; checklist?: boolean }) {
  const chat = useContext(ChatRefs);
  return reference.target === "task" ? (
    <TaskRef id={reference.id} label={label} checklist={checklist} chat={chat} />
  ) : (
    <NoteRef id={reference.id} label={label} />
  );
}
/** Plain text, with any bare `kybern://note|task/<id>` in it drawn as a reference. */
function RefText({ text, checklist }: { text: string; checklist?: boolean }) {
  if (!text.includes("kybern://")) return <>{text}</>;
  return (
    <>
      {splitKybernRefs(text).map((part, i): ReactNode =>
        "ref" in part ? (
          <RefChip key={i} reference={part.ref} label={part.text} checklist={checklist} />
        ) : (
          part.text
        ),
      )}
    </>
  );
}
function Inline({ text, checklist }: { text: string; checklist?: boolean }) {
  const { colors } = useTheme();
  const { textScale } = useTextScale();
  const fileContext = useContext(ChatFileContext);
  return (
    <>
      {text
        .split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)/g)
        .map((part, i) => {
          if (part.startsWith("**") && part.endsWith("**"))
            return (
              <Text key={i} style={{ fontWeight: "600" }}>
                {<Inline text={part.slice(2, -2)} checklist={checklist} />}
              </Text>
            );
          const codeRef =
            part.startsWith("`") && part.endsWith("`")
              ? kybernRef(part.slice(1, -1))
              : null;
          if (codeRef)
            return (
              <RefChip
                key={i}
                reference={codeRef}
                label=""
                checklist={checklist}
              />
            );
          if (part.startsWith("`") && part.endsWith("`"))
            return (
              <Text
                key={i}
                style={{
                  fontFamily: MONO,
                  fontSize: scaleFont(14, textScale),
                  backgroundColor: colors.raised,
                  color: colors.ink,
                }}
              >
                {part.slice(1, -1)}
              </Text>
            );
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
          const linked = link ? kybernRef(link[2]!) : null;
          const taskId = link ? taskLinkId(link[2]!) : null;
          if (link && (linked || taskId))
            return (
              <RefChip
                key={i}
                reference={linked ?? { target: "task", id: taskId! }}
                label={link[1]!}
                checklist={checklist}
              />
            );
          if (link)
            return (
              <Text
                key={i}
                accessibilityRole="link"
                onPress={() => {
                  const target = chatLink(link[2]!, fileContext?.basePath);
                  if (target.kind === "external") openLink(target.url);
                  else if (target.kind === "file" && fileContext) router.push({
                    pathname: "/file",
                    params: { threadId: fileContext.threadId, projectId: fileContext.projectId, path: target.path, scope: fileContext.scope ?? "thread", ...(target.line ? { line: String(target.line) } : {}) },
                  });
                  else if (target.kind === "thread") router.push({ pathname: "/thread/[id]", params: { id: target.threadId } });
                  else if (target.kind !== "anchor") Alert.alert("Unable to open link", target.kind === "file" ? "Open this file from its conversation." : "This link cannot be opened.");
                }}
                style={{
                  textDecorationLine: "underline",
                  color: colors.accent,
                }}
              >
                <ReplyLinkIcon key={link[2]} href={link[2]!} />{String.fromCharCode(0x2009)}{link[1]}
              </Text>
            );
          if (part.startsWith("*") && part.endsWith("*"))
            return (
              <Text key={i} style={{ fontStyle: "italic" }}>
                {part.slice(1, -1)}
              </Text>
            );
          return <RefText key={i} text={part} checklist={checklist} />;
        })}
    </>
  );
}
const claimTouch = () => true;
const keepTouch = () => false;
/**
 * The content of a sideways scroll inside a message. It takes the JS responder for touches that
 * start on it and keeps it, so no ancestor gets it: an answer's long-press `Pressable` (Android)
 * or the transcript list (iOS, when it scrolls under the finger). An ancestor responder blocks
 * the drag: on Android its view intercepts the moves, and on iOS the scroll view may no longer
 * cancel content touches, so it never starts. While the keyboard is up the scroll view captured
 * the touch itself, which is why sideways scrolling only worked reliably then.
 */
function ScrollContent({ style, children }: { style?: ViewStyle; children: ReactNode }) {
  return (
    <View style={style} onStartShouldSetResponder={claimTouch} onResponderTerminationRequest={keepTouch}>
      {children}
    </View>
  );
}
/**
 * A diff drawn like the desktop's diff rows (#294): removed lines on the removed tint in the removed colour, added lines
 * the same in green, hunk headers muted, context plain. Neighbouring lines of one kind share a row, so a long diff is a
 * few views; the tint runs the full width of the scroll content. Copy reads the exact source from `Code`.
 */
function DiffLines({ text }: { text: string }) {
  const { colors, dark } = useTheme();
  const { textScale } = useTextScale();
  const runs = useMemo(() => diffRuns(text), [text]);
  const wash = dark ? "29" : "1F";
  const ink = { add: colors.positive, del: colors.negative, hunk: colors.secondary, plain: colors.ink };
  const fill = { add: colors.positive + wash, del: colors.negative + wash, hunk: undefined, plain: undefined };
  return (
    <View style={{ flexGrow: 1 }}>
      {runs.map((run, i) => (
        <View
          key={i}
          style={{ paddingHorizontal: 16, flexGrow: 1, backgroundColor: fill[run.kind] }}
        >
          <Text
            selectable
            style={{
              fontFamily: MONO,
              fontSize: scaleFont(13, textScale),
              lineHeight: scaleLine(21, textScale),
              color: ink[run.kind],
            }}
          >
            {run.text || " "}
          </Text>
        </View>
      ))}
    </View>
  );
}
export const Code = memo(function Code({
  text,
  language = "",
  diff = false,
  flush = false,
}: {
  text: string;
  language?: string;
  diff?: boolean;
  /** No space of its own above and below: the block around it spaces its parts. */
  flush?: boolean;
}) {
  const { colors } = useTheme();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const { textScale } = useTextScale();
  const codeStyle = {
    fontFamily: MONO,
    fontSize: scaleFont(13, textScale),
    lineHeight: scaleLine(21, textScale),
    color: colors.ink,
  };
  return (
    <View
      style={{
        backgroundColor: colors.code,
        borderRadius: 16,
        overflow: "hidden",
        marginVertical: flush ? 0 : 8,
      }}
    >
      <View style={[styles.spread, { paddingStart: 16, paddingEnd: 4 }]}>
        <T variant="caption" tone="secondary">
          {language || (diff ? "Changes" : "Code")}
        </T>
        <IconButton
          name={copied ? "checkmark" : "doc.on.doc"}
          label={copied ? "Copied" : "Copy code"}
          size={18}
          color={colors.secondary}
          onPress={() => void Clipboard.setStringAsync(text).then(() => setCopied(true), () => {})}
        />
      </View>
      <ScrollView
        horizontal
        contentContainerStyle={{
          paddingBottom: 18,
          ...(diff ? { flexGrow: 1 } : { paddingHorizontal: 16 }),
        }}
      >
        <ScrollContent style={diff ? { flexGrow: 1 } : undefined}>
          {diff ? (
            <DiffLines text={text} />
          ) : (
            <Text selectable style={codeStyle}>
              {text}
            </Text>
          )}
        </ScrollContent>
      </ScrollView>
    </View>
  );
});
export const Markdown = memo(function Markdown({
  text,
  chat = false,
}: {
  text: string;
  /** A message in a conversation: references read their title and notice deletions. */
  chat?: boolean;
}) {
  const sections = useMemo(() => text.split(/(```[\s\S]*?(?:```|$))/g), [text]);
  return (
    <ChatRefs value={chat}>
      <View style={{ gap: 10 }}>
        {sections.filter(Boolean).map((section, s) => {
          if (section.startsWith("```")) {
            const first = section.indexOf("\n");
            const language = section.slice(3, first < 0 ? undefined : first).trim();
            // A finished mermaid fence is drawn; one still streaming stays code.
            if (language === "mermaid" && first >= 0 && section.trimEnd().endsWith("```")) {
              const source = section.slice(first + 1).replace(/```\s*$/, "").trim();
              return <MermaidBlock key={`mermaid:${s}`} source={source} code={<Code text={source} language="mermaid" />} />;
            }
            return (
              <Code
                key={`code:${s}`}
                language={language}
                diff={isDiffLanguage(language)}
                text={
                  first < 0
                    ? ""
                    : section
                        .slice(first + 1)
                        .replace(/```$/, "")
                        .trimEnd()
                }
              />
            );
          }
          return section
            .replace(/^(#{1,6} .+)$/gm, "\n\n$1\n\n")
            .trim()
            .split(/\n\s*\n/)
            .filter(Boolean)
            .map((para, p) => (
              <MarkdownParagraph key={`${s}-${p}`} para={para} />
            ));
        })}
      </View>
    </ChatRefs>
  );
});
function imageSource(image: MarkdownImage, threadId?: string) {
  if (isRemoteImage(image.target)) return { uri: image.target };
  const path = localImagePath(image.target);
  if (!path || !threadId) return undefined;
  // The thread's own machine resolves the path against its folder and refuses protected ones.
  return threadImageSource(threadId, path);
}

/** An image in a reply: shown at the column width with its caption below; a caption card when it can't load. */
/**
 * Width/height of each image once loaded, by URI, so a remounted reply draws its
 * images at their final shape instead of jumping from the placeholder height.
 */
const imageAspects = new Map<string, number>();
/** Taller images than this stop growing: they keep their shape at the column's leading edge, narrower than the column. */
const TALLEST_ASPECT = 0.6;

/** Seconds since a picture started loading; shown once it has taken this long, so a slow link is told apart from a stuck one. */
const SLOW_LOAD_SECONDS = 3;

/** The image loader keeps an error's words and loses its code. */
const TOO_BIG = fileTooBig().message;

/** The column's width for wide images; a tall one is as tall as a 0.6 image would be and keeps its own shape. */
function pictureSize(aspect: number, column: number) {
  const height = Math.min(column / aspect, column / TALLEST_ASPECT);
  return { width: Math.round(height * aspect), height: Math.round(height) };
}

function MarkdownPicture({ image }: { image: MarkdownImage }) {
  const { colors } = useTheme();
  const threadId = useContext(ChatFileContext)?.threadId;
  const source = useMemo(() => imageSource(image, threadId), [image.target, threadId]);
  // Why the last load failed, as the image loader said it, and after how long; a tap on the card loads it again.
  const [failure, setFailure] = useState<{ reason: string; seconds: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [loaded, setLoaded] = useState(false);
  const [waited, setWaited] = useState(0);
  const [aspect, setAspect] = useState(() => (source?.uri ? imageAspects.get(source.uri) : undefined));
  const [open, setOpen] = useState(false);
  const [column, setColumn] = useState(0);
  const label = imagePlaceholderText(image);
  const loading = !!source && !failure && !loaded;
  useEffect(() => {
    if (!loading) return;
    const timer = setInterval(() => setWaited(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [loading, startedAt]);
  const retry = () => {
    setFailure(null);
    setLoaded(false);
    setWaited(0);
    setStartedAt(Date.now());
    setAttempt((n) => n + 1);
  };
  // Another try can't get it through: only another way to the computer does.
  const tooBig = failure?.reason.includes(TOO_BIG);
  const again = !!failure && !tooBig;
  const unavailable = tooBig ? "Over 25 MB, too big for Kybern Connect. Open it on the same network as the computer." : "Image unavailable";
  if (!source || failure) {
    const card = (
      <View
        accessible={!again}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          padding: 12,
          borderRadius: radius.md,
          borderCurve: "continuous",
          backgroundColor: colors.card,
        }}
      >
        <Icon name="photo" size={20} color={colors.secondary} />
        <View style={{ flex: 1 }}>
          <T variant="footnote">{label}</T>
          <T variant="footnote" tone="secondary">
            {unavailable}
          </T>
          {again && (
            <T variant="footnote" tone="secondary" selectable>
              {`${failure.reason} (after ${failure.seconds}s). Tap to try again.`}
            </T>
          )}
        </View>
      </View>
    );
    return again ? (
      <Tap label={`${label}. ${unavailable}. Tap to try again`} onPress={retry} feedback="none">
        {card}
      </Tap>
    ) : (
      card
    );
  }
  return (
    <View style={{ gap: 6 }} onLayout={(e) => setColumn(e.nativeEvent.layout.width)}>
      <Tap
        label={`${label}. Open full screen`}
        onPress={() => setOpen(true)}
        feedback="none"
        style={aspect && column ? { alignSelf: "flex-start" } : undefined}
      >
        <AuthedImage
          key={attempt}
          source={source}
          accessibilityIgnoresInvertColors
          onError={({ nativeEvent }) =>
            setFailure({
              reason: String((nativeEvent as { error?: unknown }).error ?? "").trim() || "The image did not load",
              seconds: Math.round((Date.now() - startedAt) / 100) / 10,
            })
          }
          onLoad={({ nativeEvent: { source: loadedSource } }) => {
            setLoaded(true);
            if (!source?.uri || !loadedSource?.width || !loadedSource?.height) return;
            const next = loadedSource.width / loadedSource.height;
            imageAspects.set(source.uri, next);
            setAspect(next);
          }}
          // Until the size is known the frame is a fixed-height placeholder; then it takes the image's shape.
          style={[
            { borderRadius: 14 },
            aspect && column
              ? pictureSize(aspect, column)
              : { width: "100%", height: 240, backgroundColor: colors.card },
          ]}
          resizeMode="contain"
        />
        {loading && waited >= SLOW_LOAD_SECONDS && (
          <View pointerEvents="none" style={{ position: "absolute", left: 12, bottom: 10 }}>
            <T variant="footnote" tone="secondary">{`Loading… ${waited}s`}</T>
          </View>
        )}
      </Tap>
      {!!image.alt && (
        <T variant="footnote" tone="secondary">
          {image.alt}
        </T>
      )}
      {open && <Lightbox source={source} label={label} onClose={() => setOpen(false)} />}
    </View>
  );
}
// Completed paragraphs retain native text, selection and table scroll state while
// the current paragraph grows. Only its changed string crosses this memo boundary.
const MarkdownParagraph = memo(function MarkdownParagraph({
  para,
}: {
  para: string;
}) {
  const { colors } = useTheme();
  const pictures = splitImages(para);
  if (pictures.length)
    return (
      <View style={{ gap: 10 }}>
        {pictures.map((part, i) =>
          "image" in part ? (
            <MarkdownPicture key={i} image={part.image} />
          ) : (
            <MarkdownParagraph key={i} para={part.text} />
          ),
        )}
      </View>
    );
  const lines = para.split("\n");
  if (
    lines.length > 1 &&
    /^\s*\|?\s*:?-{3,}/.test(lines[1]!) &&
    lines[0]!.includes("|")
  ) {
    const rows = [tableCells(lines[0]!), ...lines.slice(2).map(tableCells)];
    const widths = tableColumnWidths(rows);
    return (
      // The scroll view owns horizontal drags that start on the table (`ScrollContent` keeps the
      // touch away from ancestors), and the content width is set outright so it is never clamped
      // to the column. Vertical drags still reach the transcript.
      <ScrollView
        horizontal
        nestedScrollEnabled
        directionalLockEnabled
        showsHorizontalScrollIndicator={false}
        style={{ marginVertical: 8, flexGrow: 0 }}
      >
        <ScrollContent
          style={{
            width: widths.reduce((sum, w) => sum + w, 0) + 2,
            borderWidth: 1,
            borderColor: colors.line,
            borderRadius: 12,
            overflow: "hidden",
          }}
        >
          {rows.map((row, r) => (
            <View
              key={r}
              style={{
                flexDirection: "row",
                backgroundColor: r === 0 ? colors.raised : undefined,
                borderBottomWidth: r < rows.length - 1 ? 1 : 0,
                borderBottomColor: colors.line,
              }}
            >
              {widths.map((width, c) => (
                <View key={c} style={{ width, padding: 12 }}>
                  <T selectable variant={r === 0 ? "label" : "footnote"}>
                    <Inline text={row[c] ?? ""} />
                  </T>
                </View>
              ))}
            </View>
          ))}
        </ScrollContent>
      </ScrollView>
    );
  }
  if (/^#{1,6}\s/.test(para)) {
    // September headings: `#` at title size, every other level at heading size.
    return (
      <T
        variant={para.startsWith("# ") ? "title" : "heading"}
        style={{ marginTop: 12 }}
      >
        <Inline text={para.replace(/^#{1,6}\s/, "")} />
      </T>
    );
  }
  if (/^[-*_]{3,}$/.test(para))
    return (
      <View
        style={{
          height: 1,
          backgroundColor: colors.line,
          marginVertical: 8,
        }}
      />
    );
  if (/^>/.test(para))
    return (
      <View
        style={{
          borderStartWidth: 2,
          borderColor: colors.line,
          paddingStart: 16,
        }}
      >
        <T variant="prose" tone="secondary" selectable>
          <Inline text={para.replace(/^> ?/gm, "")} />
        </T>
      </View>
    );
  if (/^(?:[-*+] |\d+\. )/m.test(para))
    return (
      <View style={{ gap: 8 }}>
        {para.split("\n").map((line, i) => {
          const match = /^(\s*)([-*+]|\d+\.)\s(.*)$/.exec(line);
          // Checklist items (`- [ ] item`) show a checkbox instead of a bullet.
          const task = match ? /^\[( |x|X)\]\s+(.*)$/.exec(match[3]!) : null;
          const checked = task ? task[1] !== " " : false;
          return (
            <View
              key={i}
              style={{
                flexDirection: "row",
                paddingStart: match ? Math.min(match[1]!.length * 4, 32) : 0,
                gap: 10,
              }}
            >
              {task ? (
                <View
                  accessible
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked }}
                  style={{ minWidth: 15, paddingTop: 3 }}
                >
                  <Icon
                    name={checked ? "checkmark.square.fill" : "square"}
                    size={19}
                    color={checked ? colors.accent : colors.secondary}
                  />
                </View>
              ) : (
                match && (
                  <T variant="prose" tone="secondary" style={{ minWidth: 15 }}>
                    {/\d/.test(match[2]!) ? match[2] : "•"}
                  </T>
                )
              )}
              <T
                variant="prose"
                selectable
                tone={checked ? "secondary" : "ink"}
                style={{
                  flex: 1,
                  textDecorationLine: checked ? "line-through" : "none",
                }}
              >
                <Inline text={task ? task[2]! : (match?.[3] ?? line)} checklist={!!task} />
              </T>
            </View>
          );
        })}
      </View>
    );
  return (
    <T variant="prose" selectable>
      <Inline text={para} />
    </T>
  );
});
