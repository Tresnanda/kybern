// One file: source or rendered Markdown, copy, add to the message, and a quick edit. Saving
// sends the version the edit started from, so a file that changed on the computer is never
// overwritten silently: the user reloads it or keeps their own text.
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChatFileContext } from "../src/state/chatFileContext";
import type { FilesReadResult } from "../src/state/protocol";
import { InSandbox } from "../src/features/Sandbox";
import { errorText, knownThread, rawErrorMessage, rpc } from "../src/state/runtime";
import { addContext } from "../src/state/draft";
import { Alert, confirm } from "../src/ui/Alert";
import { Markdown } from "../src/ui/Markdown";
import { SourceCode } from "../src/ui/SourceCode";
import { showToast } from "../src/ui/Toast";
import { ChromeInset, PageActions, PageChrome } from "../src/ui/glass/PageChrome";
import type { MenuItem } from "../src/ui/menuModel";
import {
  Button,
  Empty,
  ErrorBanner,
  T,
  Tap,
  styles,
} from "../src/ui/primitives";
import { MONO, useTextScale, useTheme, useType } from "../src/ui/theme";
import { Working } from "../src/ui/Working";
import { TextInput } from "../src/ui/Text";

/** Largest file the phone reads, and so the largest it can edit whole. */
const MAX_BYTES = 128000;
const CONFLICT = -32004;

export default function FileScreen() {
  const { projectId, threadId, path, scope, line } = useLocalSearchParams<{
    projectId: string;
    threadId?: string;
    path: string;
    scope?: string;
    line?: string;
  }>();
  const [file, setFile] = useState<FilesReadResult>();
  const [raw, setRaw] = useState(!!line);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const scroll = useRef<ScrollView>(null);
  const { fontScale } = useWindowDimensions();
  const { textScale } = useTextScale();
  const type = useType();
  const insets = useSafeAreaInsets();
  // The files of a thread in a sandbox are only there, never the project's on the computer.
  const thread = !!threadId && (scope === "thread" || !!knownThread(threadId)?.sandbox);
  const fileContext = useMemo(() => threadId ? { threadId, projectId, basePath: path, scope: scope === "thread" ? "thread" as const : "project" as const } : null, [threadId, projectId, path, scope]);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const { colors } = useTheme();
  const name = path.split("/").at(-1) ?? "File";
  const language = path.split(".").at(-1)?.toLowerCase() ?? "";
  const markdown = /^(md|mdx|markdown)$/.test(language);
  const dirty = editing && !!file && text !== file.content;
  const editable = !!file && !file.binary && !file.truncated;
  const read = () =>
    thread
      ? rpc("threads.files.read", { thread_id: threadId!, path, max_bytes: MAX_BYTES })
      : rpc("files.read", { project_id: projectId, thread_id: threadId, path, max_bytes: MAX_BYTES });
  useEffect(() => {
    let alive = true;
    setError("");
    setFile(undefined);
    void read()
      .then((data) => {
        if (alive) setFile(data);
      })
      .catch((e) => {
        if (alive) setError((e as { code?: number }).code === -32601 ? "Update Kybern on the connected computer to open chat file links." : errorText(e, "open this file"));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, threadId, scope, path, retry]);

  async function save(overwrite = false) {
    if (!file) return;
    setSaving(true);
    setError("");
    const params = { path, content: text, ...(overwrite ? {} : { expected_version: file.version }) };
    try {
      const saved = thread
        ? await rpc("threads.files.write", { thread_id: threadId!, ...params })
        : await rpc("files.write", { project_id: projectId, thread_id: threadId, ...params });
      setFile({ ...file, content: text, version: saved.version, size: saved.size });
      setEditing(false);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Saved ${name}`);
    } catch (e) {
      if ((e as { code?: number }).code === CONFLICT || /changed on disk/.test(rawErrorMessage(e))) conflict();
      else setError(errorText(e, `save ${name}`));
    } finally {
      setSaving(false);
    }
  }
  function conflict() {
    Alert.alert(`“${name}” changed ${thread && knownThread(threadId!)?.sandbox ? "in the sandbox" : "on your computer"}`, "Reload it to see the new version and lose your edits, or keep your text and replace the file.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Reload",
        onPress: () =>
          void read().then(
            (data) => {
              setFile(data);
              setText(data.content);
              setEditing(false);
            },
            (e) => setError(errorText(e, "open this file")),
          ),
      },
      { text: "Keep mine", style: "destructive", onPress: () => void save(true) },
    ]);
  }
  function stopEditing() {
    if (!dirty) return setEditing(false);
    confirm({
      title: "Discard your edits?",
      message: `Your changes to ${name} have not been saved.`,
      confirm: "Discard",
      onConfirm: () => setEditing(false),
    });
  }
  const fileMenu: MenuItem[] = [
    ...(file && !file.binary
      ? [
          {
            title: "Copy contents",
            icon: "doc.on.doc" as const,
            onPress: () => {
              void Clipboard.setStringAsync(file.content);
              showToast("Contents copied");
            },
          },
        ]
      : []),
    {
      title: "Copy path",
      icon: "link" as const,
      onPress: () => {
        void Clipboard.setStringAsync(path);
        showToast("Path copied");
      },
    },
  ];

  return (
    <ChatFileContext value={fileContext}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
      <PageChrome
        title={name}
        left={
          editing ? (
            <PageActions actions={[{ text: "Cancel", label: "Cancel editing", onPress: stopEditing }]} />
          ) : undefined
        }
        actions={
          editing
            ? [{ text: "Save", label: `Save ${name}`, prominent: true, disabled: !dirty || saving, onPress: () => void save() }]
            : [
                {
                  text: "Edit",
                  label: `Edit ${name}`,
                  disabled: !editable,
                  onPress: () => {
                    setText(file!.content);
                    setRaw(true);
                    setEditing(true);
                  },
                },
                { menu: fileMenu, title: name, label: "File actions" },
              ]
        }
      >
      <Stack.Screen options={{ gestureEnabled: !dirty }} />
      <ChromeInset>
        <View style={{ paddingHorizontal: 20, paddingVertical: 10, gap: 12 }}>
          <T variant="caption" tone="secondary" selectable>
            {path}{line ? ` · Line ${line}` : ""}
          </T>
          {markdown && !editing && (
            <View
              style={[
                styles.line,
                { backgroundColor: colors.raised, padding: 3, borderRadius: 14 },
              ]}
            >
              {[false, true].map((source) => (
                <Tap
                  key={String(source)}
                  label={source ? "Show raw Markdown" : "Show rendered Markdown"}
                  selected={raw === source}
                  onPress={() => setRaw(source)}
                  style={{
                    flex: 1,
                    alignItems: "center",
                    borderRadius: 11,
                    backgroundColor: raw === source ? colors.surface : undefined,
                  }}
                >
                  <T variant="caption">{source ? "Raw" : "Preview"}</T>
                </Tap>
              ))}
            </View>
          )}
          {editing && dirty && (
            <T variant="caption" tone="secondary">
              Edited · not saved
            </T>
          )}
        </View>
        {editing ? (
          <>
            <ErrorBanner error={error} />
            <TextInput
              value={text}
              onChangeText={setText}
              multiline
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              smartInsertDelete={false}
              textAlignVertical="top"
              accessibilityLabel={`Edit ${name}`}
              selectionColor={colors.accent}
              underlineColorAndroid="transparent"
              style={[
                type.code,
                {
                  flex: 1,
                  color: colors.ink,
                  fontFamily: MONO,
                  letterSpacing: 0,
                  paddingHorizontal: 20,
                  paddingBottom: insets.bottom + 20,
                },
              ]}
            />
          </>
        ) : (
          <>
        <ScrollView
          ref={scroll}
          onContentSizeChange={() => {
            const target = Number(line);
            if (file && raw && Number.isSafeInteger(target) && target > 0) scroll.current?.scrollTo({ y: Math.max(0, (target - 1) * 21 * fontScale * textScale), animated: false });
          }}
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingBottom: 24 }}
        >
          {!!error && (
            <InSandbox thread={thread ? knownThread(threadId!) : null}>
              <ErrorBanner error={error} onRetry={() => setRetry((n) => n + 1)} />
            </InSandbox>
          )}
          {!file && !error ? (
            <Working label="Opening file" />
          ) : file?.binary ? (
            <Empty
              title="Binary file"
              detail="This file can't be shown as text."
            />
          ) : file ? (
            markdown && !raw ? (
              <View style={{ paddingHorizontal: 20 }}>
                <Markdown text={file.content} />
              </View>
            ) : (
              <SourceCode text={file.content} language={language} />
            )
          ) : null}
          {file?.truncated && (
            <T variant="caption" tone="secondary" style={{ padding: 20 }}>
              Showing the first 128 KB. Edit larger files on your computer.
            </T>
          )}
        </ScrollView>
        <View
          style={{ paddingHorizontal: 20, paddingTop: 10, paddingBottom: Math.max(insets.bottom, 30) }}
        >
          <Button
            role="tinted"
            onPress={() => {
              addContext(threadId ?? "new", { type: "file_mention", path });
              if (threadId)
                router.dismissTo({
                  pathname: "/thread/[id]",
                  params: { id: threadId },
                });
              else router.dismissTo("/");
            }}
          >
            Add to message
          </Button>
        </View>
          </>
        )}
      </ChromeInset>
      </PageChrome>
      </KeyboardAvoidingView>
    </ChatFileContext>
  );
}
