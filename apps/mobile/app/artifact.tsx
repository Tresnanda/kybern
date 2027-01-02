import { Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { WebView } from "react-native-webview";
import { openMachinePage, type OwnedPage } from "../src/state/machineRequests";
import {
  errorText,
  knownThread,
  rpc,
  useApp,
  useThreadConnection,
} from "../src/state/runtime";
import { useOverConnect } from "../src/state/connectBlock";
import { problemOf } from "../../../packages/kybern-client/src/problem";
import { SANDBOX_SUBJECTS } from "../../../packages/kybern-client/src/types";
import { InSandbox } from "../src/features/Sandbox";
import { Markdown } from "../src/ui/Markdown";
import { Tap, Icon, ErrorBanner, T } from "../src/ui/primitives";
import { useTheme } from "../src/ui/theme";

export default function ArtifactPreview() {
  const { threadId, path, title } = useLocalSearchParams<{
    threadId: string;
    path: string;
    title?: string;
  }>();
  const { colors } = useTheme();
  const app = useApp();
  const [source, setSource] = useState<string | null>(null);
  const [uri, setUri] = useState("");
  const [error, setError] = useState("");
  const [code, setCode] = useState(false);
  // An older computer doesn't show a sandbox's page: its source is shown.
  const [sourceOnly, setSourceOnly] = useState(false);
  const sandbox = !!knownThread(threadId)?.sandbox;
  const overConnect = useOverConnect(useThreadConnection(threadId).machineId);
  const markdown = /\.(md|markdown)$/i.test(path ?? "");
  useEffect(() => {
    let alive = true;
    let page: OwnedPage | null = null;
    setSource(null);
    setUri("");
    setError("");
    setSourceOnly(false);
    void rpc("threads.artifacts.read", { thread_id: threadId, path })
      .then(async (result) => {
        if (result.binary || result.truncated)
          throw new Error(
            "This file is binary or larger than 1 MB. Open the hosted artifact instead.",
          );
        if (alive) setSource(result.content);
        if (!markdown && overConnect) {
          if (alive) setSourceOnly(true);
        } else if (!markdown) {
          const result = await rpc("threads.artifacts.preview", {
            thread_id: threadId,
            path,
          }).catch((e) => {
            if (problemOf(e)?.subject !== SANDBOX_SUBJECTS.unsupported) throw e;
            return null;
          });
          if (!result) {
            if (alive) setSourceOnly(true);
            return;
          }
          const opened = await openMachinePage(`/artifact-preview/${encodeURIComponent(result.ticket)}`, { threadId });
          if (!alive) return opened.close();
          page = opened;
          setUri(opened.url);
        }
      })
      .catch((e) => {
        if (alive) setError(errorText(e, "open the artifact"));
      });
    return () => {
      alive = false;
      page?.close();
    };
  }, [threadId, path, markdown, app.activeId, overConnect]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen options={{ title: title ?? "Artifact" }} />
      <View style={{ paddingHorizontal: 16, paddingVertical: 8, gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View style={{ flex: 1, gap: 2 }}>
            <T variant="caption" tone="secondary" numberOfLines={1}>
              {path?.split("/").pop()}
            </T>
            <T variant="caption" tone="muted">
              {overConnect && !markdown ? "The page needs the same Wi-Fi as your computer, or Tailscale. This is its source." : sandbox ? "From the sandbox" : "Local preview"}
            </T>
          </View>
          {!sourceOnly && <Tap
            label={code ? "Show preview" : "View source"}
            selected={code}
            static
            onPress={() => setCode((v) => !v)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 12,
              borderRadius: 14,
              backgroundColor: colors.surface,
            }}
          >
            <Icon name={code ? "doc.text" : "terminal"} size={16} />
            <T variant="caption">{code ? "Preview" : "Source"}</T>
          </Tap>}
        </View>
        {!!error && (
          <InSandbox thread={knownThread(threadId)}>
            <ErrorBanner error={error} />
          </InSandbox>
        )}
      </View>
      {source === null ? (
        !error && <T style={{ padding: 16 }}>Loading preview…</T>
      ) : (
        <>
          {/* Keep the WebView mounted when viewing source: preview tickets are single-use. */}
          {!markdown && !!uri && (
            <View
              style={{
                flex: code ? 0 : 1,
                height: code ? 0 : undefined,
                overflow: "hidden",
              }}
              pointerEvents={code ? "none" : "auto"}
            >
              <WebView
                source={{ uri }}
                originWhitelist={[new URL(uri).origin]}
                onShouldStartLoadWithRequest={(request) =>
                  request.url === uri || request.url === "about:blank"
                }
                javaScriptEnabled
                domStorageEnabled={false}
                sharedCookiesEnabled={false}
                thirdPartyCookiesEnabled={false}
                allowFileAccess={false}
                allowFileAccessFromFileURLs={false}
                allowUniversalAccessFromFileURLs={false}
                setSupportMultipleWindows={false}
                onError={(event) => setError(event.nativeEvent.description)}
                style={{ flex: 1, backgroundColor: "white" }}
              />
            </View>
          )}
          {(code || markdown || sourceOnly) && (
            <ScrollView contentContainerStyle={{ padding: 16 }}>
              {code || !markdown ? (
                <T variant="mono" selectable>
                  {source}
                </T>
              ) : (
                <Markdown text={source} />
              )}
            </ScrollView>
          )}
        </>
      )}
    </View>
  );
}
