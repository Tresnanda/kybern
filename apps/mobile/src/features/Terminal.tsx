import { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Linking, ScrollView, View } from "react-native";
import { connectorLoginOutput } from "../../../../packages/kybern-client/src/connectorLogin";
import { Alert } from "../ui/Alert";
import { WebView } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme, useType } from "../ui/theme";
import { terminalEdit } from "../lib/terminalInput";
import terminalHtml from "../generated/terminal.json";
import {
  type TerminalInfo,
  type TerminalOutputNotification,
} from "../state/protocol";
import { terminalAgentClis } from "../../../../packages/kybern-client/src/sandboxAgentChoice";
import { errorText, knownThread, rpc, threadMachine, useThreadConnection } from "../state/runtime";
import { useProviders } from "../state/machineProviders";
import { ownerClient } from "../state/machineRequests";
import {
  Button,
  Empty,
  ErrorBanner,
  Field,
  Icon,
  IconButton,
  T,
  Tap,
  styles,
} from "../ui/primitives";
import { TextInput } from "../ui/Text";
import { MenuButton, useMenuSurface } from "../ui/ActionMenu";
import { GLASS_HIDDEN } from "../ui/glass/mode";
import { measureTrigger } from "../ui/measure";
import type { MenuItem } from "../ui/menuModel";
import { ProviderMark } from "../ui/ProviderMark";

function base64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}
export function Terminal({ threadId, initialTerminalId, connectorLogin = false, embedded = false }: { threadId: string; initialTerminalId?: string; connectorLogin?: boolean; embedded?: boolean }) {
  // The thread's own machine runs its terminals: list, subscribe, keystrokes and resizes all go there (#245).
  const connection = useThreadConnection(threadId);
  const online = connection.open;
  const providers = useProviders(connection.remote && connection.machineId ? { machineId: connection.machineId, reachable: online } : undefined);
  const [terminals, setTerminals] = useState<TerminalInfo[]>([]);
  const [selected, setSelected] = useState(initialTerminalId ?? "");
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [redirect, setRedirect] = useState("");
  const { colors, dark } = useTheme();
  const type = useType();
  const insets = useSafeAreaInsets();
  const [keyboard, setKeyboard] = useState(false);
  const [control, setControl] = useState(false);
  const controlRef = useRef(false);
  controlRef.current = control;
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () =>
      setKeyboard(true),
    );
    const hide = Keyboard.addListener("keyboardDidHide", () =>
      setKeyboard(false),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState({ index: 0, total: 0 });
  // Agent CLIs installed on the computer open as their own terminal tab (desktop parity). A sandbox has its own.
  const clis = terminalAgentClis(providers, !!knownThread(threadId)?.sandbox);
  // What a new tab can run: each CLI with its agent's mark.
  const cliItems: MenuItem[] = clis.map((p) => ({
    title: p.display_name,
    leading: <ProviderMark kind={p.kind} size={16} color={colors.ink} />,
    onPress: () => void create([p.binary_path!]),
  }));
  const tabItems: MenuItem[] = [{ title: "Shell", icon: "terminal", onPress: () => void create() }, ...cliItems];
  const cliMenu = useMenuSurface();
  const cliButton = useRef<View>(null);
  const find = (text: string, step: number) =>
    web.current?.injectJavaScript(`window.findInTerminal(${JSON.stringify(text)}, ${step}); true;`);
  const endSearch = () => {
    setSearching(false);
    setQuery("");
    setHit({ index: 0, total: 0 });
    find("", 0);
  };
  const web = useRef<WebView>(null);
  const input = useRef<TextInput>(null);
  const inputQueue = useRef<Promise<unknown>>(Promise.resolve());
  const keyboardTextRef = useRef("");
  const selectedRef = useRef("");
  selectedRef.current = selected;
  const reload = useCallback(async () => {
    const r = await rpc("terminals.list", { thread_id: threadId });
    setError("");
    setTerminals(r.terminals);
    setSelected((s) =>
      r.terminals.some((t) => t.id === s) ? s : (r.terminals[0]?.id ?? ""),
    );
  }, [threadId]);
  useEffect(() => {
    void reload().catch((e) => setError(errorText(e, "open the terminal")));
  }, [reload, online]);
  useEffect(() => {
    if (!selected || !ready || !online) return;
    const client = ownerClient({ threadId });
    if (!client) return;
    let alive = true;
    web.current?.injectJavaScript("window.resetTerminal(); true;");
    const loginOutput = connectorLogin && selected === initialTerminalId ? connectorLoginOutput() : null;
    const off = client.onNotification("terminal.output", (raw) => {
      const event = raw as TerminalOutputNotification;
      if (alive && event.terminal_id === selected) {
        web.current?.injectJavaScript(
          `window.writeOutput(${JSON.stringify(event.data)}); true;`,
        );
        const url = loginOutput?.(event.data);
        if (url) setLoginUrl(url);
      }
    });
    const exit = client.onNotification("terminal.exited", () => {
      if (alive) void reload().catch((e) => setError(errorText(e, "refresh the terminals")));
    });
    const subscribe = () =>
      client
        .call("terminals.subscribe", { terminal_id: selected, replay: true })
        .catch((e) => {
          if (alive) setError(errorText(e, "attach to the terminal"));
        });
    // The daemon dropped output this client could not keep up with: redraw from the replay.
    const lagged = client.onNotification("terminal.lagged", (raw) => {
      if (!alive || (raw as { terminal_id?: string }).terminal_id !== selected) return;
      web.current?.injectJavaScript("window.resetTerminal(); true;");
      void subscribe();
    });
    void subscribe();
    return () => {
      alive = false;
      off();
      exit();
      lagged();
      void client
        .call("terminals.unsubscribe", { terminal_id: selected })
        .catch(() => {});
    };
  }, [selected, ready, online, threadId, reload, connectorLogin, initialTerminalId]);
  useEffect(() => {
    if (ready)
      web.current?.injectJavaScript(
        `window.setTerminalTheme(${JSON.stringify({ background: colors.background, foreground: colors.ink, cursor: colors.accent, selectionBackground: dark ? "#355373" : "#BBD8F9", dark })}); true;`,
      );
  }, [ready, colors, dark]);
  useEffect(() => {
    setControl(false);
    setSearching(false);
    setQuery("");
    setHit({ index: 0, total: 0 });
  }, [selected]);
  async function create(command?: string[]) {
    setBusy(true);
    setError("");
    try {
      const terminal = await rpc("terminals.create", {
        thread_id: threadId,
        cols: 48,
        rows: 24,
        ...(command ? { command } : {}),
      });
      await reload();
      setSelected(terminal.id);
    } catch (e) {
      setError(errorText(e, "open a terminal"));
    } finally {
      setBusy(false);
    }
  }
  async function send(text: string) {
    if (!selected) return;
    if (controlRef.current && text.length === 1) {
      const code = text.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) text = String.fromCharCode(code - 64);
      else if (text === " ") text = "\x00";
      else if (text === "?") text = "\x7f";
      controlRef.current = false;
      setControl(false);
    }
    const client = ownerClient({ threadId });
    if (!client) return;
    const terminalId = selected;
    // The daemon dispatches RPCs concurrently. Keep keystrokes in their original
    // order, including control keys, even when a preceding write awaits the PTY.
    const data = base64(text);
    const write = inputQueue.current
      .catch(() => {})
      .then(() =>
        client.call("terminals.input", { terminal_id: terminalId, data }),
      );
    inputQueue.current = write;
    try {
      await write;
      return true;
    } catch (e) {
      setError(errorText(e, "type in the terminal"));
      return false;
    }
  }
  async function completeLogin() {
    setBusy(true);
    try { if (await send(redirect.trim() + "\r")) setRedirect(""); }
    finally { setBusy(false); }
  }

  function close() {
    Alert.alert(
      "Close this terminal?",
      "The shell and processes running in it will stop.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Close terminal",
          style: "destructive",
          onPress: () => {
            void rpc("terminals.close", { terminal_id: selected }, threadMachine(threadId))
              .then(reload)
              .catch((e) => setError(errorText(e, "close the terminal")));
          },
        },
      ],
    );
  }
  return (
    <View style={{ flex: 1, gap: 4 }}>
      <ErrorBanner error={error} onRetry={() => void reload().catch((e) => setError(errorText(e, "reload the terminals")))} />
      {connectorLogin && selected === initialTerminalId && <View style={{ paddingHorizontal: 16, gap: 8 }}>
        {loginUrl && <Button role="tinted" onPress={() => void Linking.openURL(loginUrl).catch(e => setError(errorText(e, "open the sign-in page")))}>Sign in on {new URL(loginUrl).hostname}</Button>}
        <T variant="caption" tone="secondary">After signing in, paste the full redirect URL when Claude asks for it.</T>
        <Field label="Sign-in redirect URL" hideLabel secureTextEntry autoCapitalize="none" autoCorrect={false} value={redirect} onChangeText={setRedirect} placeholder="Paste the redirect URL" />
        <Button role="tinted" busy={busy} disabled={!ready || !redirect.trim() || !online} onPress={() => void completeLogin()}>Complete sign-in</Button>
      </View>}
      {terminals.length > 0 && (
        <View style={[styles.spread, { paddingHorizontal: 16 }]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 6 }}
            keyboardShouldPersistTaps="always"
          >
            {terminals.map((t) => (
              <Tap
                key={t.id}
                label={`${t.title || "Shell"}${t.alive ? "" : ", exited"}`}
                selected={t.id === selected}
                onPress={() => setSelected(t.id)}
                style={{
                  paddingHorizontal: 12,
                  borderRadius: 18,
                  backgroundColor:
                    selected === t.id ? colors.raised : "transparent",
                }}
              >
                <T
                  variant="caption"
                  tone={selected === t.id ? "ink" : "secondary"}
                >
                  {t.title || "Shell"}
                  {!t.alive ? " · Exited" : ""}
                </T>
              </Tap>
            ))}
          </ScrollView>
          {!!selected && (
            <IconButton
              name="magnifyingglass"
              label={searching ? "Hide search" : "Search scrollback"}
              onPress={() => (searching ? endSearch() : setSearching(true))}
            />
          )}
          {!!selected && (
            <IconButton name="xmark" label="Close terminal" onPress={close} />
          )}
          {clis.length ? (
            <MenuButton icon="plus" label="New terminal" title="Open in a new tab" items={tabItems} disabled={busy || !online} />
          ) : (
            <IconButton name="plus" label="New terminal" onPress={() => void create()} disabled={busy || !online} />
          )}
        </View>
      )}
      {searching && !!selected && (
        <View style={[styles.line, { gap: 4, paddingHorizontal: 16 }]}>
          <View
            style={{
              ...styles.line,
              flex: 1,
              backgroundColor: colors.raised,
              borderRadius: 15,
              paddingHorizontal: 13,
            }}
          >
            <Icon name="magnifyingglass" size={16} color={colors.secondary} />
            <TextInput
              underlineColorAndroid="transparent"
              accessibilityLabel="Search scrollback"
              placeholder="Search scrollback"
              value={query}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              onChangeText={(text) => {
                setQuery(text);
                find(text, 0);
              }}
              onSubmitEditing={() => find(query, -1)}
              placeholderTextColor={colors.muted}
              selectionColor={colors.accent}
              style={[type.body, { color: colors.ink, flex: 1, minHeight: 44 }]}
            />
            <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {query ? (hit.total ? `${hit.index} of ${hit.total}` : "None") : ""}
            </T>
          </View>
          <IconButton name="chevron.up" label="Previous match" disabled={!hit.total} onPress={() => find(query, -1)} />
          <IconButton name="chevron.down" label="Next match" disabled={!hit.total} onPress={() => find(query, 1)} />
        </View>
      )}
      {!selected ? (
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            paddingHorizontal: 24,
            paddingBottom: 40,
          }}
        >
          <View style={{ width: "100%", maxWidth: 480, alignSelf: "center" }}>
            <Empty
              icon="terminal"
              title="No terminals open"
              detail={
                clis.length
                  ? "Run commands or an agent CLI in this thread’s workspace."
                  : "Run commands in this thread’s workspace."
              }
              action={
                <View style={{ gap: 10, alignSelf: "stretch" }}>
                  <Button
                    busy={busy}
                    disabled={!online}
                    onPress={() => void create()}
                  >
                    Open a terminal
                  </Button>
                  {clis.length > 0 && (
                    // The button becomes the menu of CLIs, as every chooser does.
                    <View ref={cliButton} collapsable={false} style={cliMenu.active ? GLASS_HIDDEN : undefined}>
                      <Button
                        role="tinted"
                        disabled={!online || busy}
                        onPress={() =>
                          measureTrigger(cliButton.current, (origin) =>
                            cliMenu.show({
                              items: cliItems,
                              title: "Open an agent CLI",
                              origin,
                              originRadius: 18,
                              source: <Button role="tinted" onPress={() => {}}>Open an agent CLI</Button>,
                            }),
                          )
                        }
                      >
                        Open an agent CLI
                      </Button>
                    </View>
                  )}
                  {cliMenu.element}
                </View>
              }
            />
          </View>
        </ScrollView>
      ) : (
        <>
          <View
            style={{
              flex: 1,
              minHeight: 80,
              overflow: "hidden",
              backgroundColor: colors.background,
            }}
          >
            <WebView
              ref={web}
              source={{ html: terminalHtml, baseUrl: "about:blank" }}
              originWhitelist={["about:blank"]}
              onShouldStartLoadWithRequest={(request) =>
                request.url === "about:blank"
              }
              onLoadStart={() => setReady(false)}
              javaScriptEnabled
              keyboardDisplayRequiresUserAction={false}
              hideKeyboardAccessoryView
              automaticallyAdjustContentInsets={false}
              scrollEnabled={false}
              style={{ backgroundColor: colors.background }}
              onMessage={(event) => {
                try {
                  const message = JSON.parse(event.nativeEvent.data) as {
                    type: string;
                    data?: string;
                    cols?: number;
                    rows?: number;
                    index?: number;
                    total?: number;
                  };
                  if (message.type === "ready") setReady(true);
                  if (message.type === "search")
                    setHit({ index: Number(message.index) || 0, total: Number(message.total) || 0 });
                  if (message.type === "focus") input.current?.focus();
                  if (
                    message.type === "input" &&
                    typeof message.data === "string"
                  )
                    void send(message.data);
                  if (
                    (message.type === "resize" || message.type === "ready") &&
                    selectedRef.current &&
                    Number.isInteger(message.cols) &&
                    Number.isInteger(message.rows)
                  )
                    void rpc("terminals.resize", {
                      terminal_id: selectedRef.current,
                      cols: message.cols!,
                      rows: message.rows!,
                    }, threadMachine(threadId)).catch((e) => setError(errorText(e, "resize the terminal")));
                } catch {
                  setError(
                    "Terminal display could not process an update. Reopen this workspace.",
                  );
                }
              }}
            />
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 12,
              paddingTop: 8,
              paddingBottom:
                keyboard || embedded ? 8 : Math.max(12, insets.bottom),
            }}
          >
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="always"
              contentContainerStyle={{ gap: 8 }}
              style={{ flex: 1 }}
            >
              <View
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.raised,
                  borderRadius: 22,
                }}
              >
                <Tap
                  label="Escape"
                  onPress={() => void send("\x1b")}
                  style={{ width: 44, alignItems: "center" }}
                >
                  <T variant="caption">esc</T>
                </Tap>
                <Tap
                  label="Control modifier"
                  selected={control}
                  onPress={() => setControl(!control)}
                  style={{
                    width: 48,
                    alignItems: "center",
                    borderRadius: 22,
                    backgroundColor: control ? colors.accentSoft : undefined,
                  }}
                >
                  <T variant="caption" tone={control ? "accent" : "ink"}>
                    ctrl
                  </T>
                </Tap>
                <Tap
                  label="Tab"
                  onPress={() => void send("\t")}
                  style={{ width: 44, alignItems: "center" }}
                >
                  <T variant="caption">tab</T>
                </Tap>
              </View>
              <View
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.raised,
                  borderRadius: 22,
                }}
              >
                {["~", "|", "/", "-"].map((value) => (
                  <Tap
                    key={value}
                    label={`Type ${value}`}
                    onPress={() => void send(value)}
                    style={{ width: 44, alignItems: "center" }}
                  >
                    <T variant="mono">{value}</T>
                  </Tap>
                ))}
              </View>
              <View
                style={{
                  flexDirection: "row",
                  backgroundColor: colors.raised,
                  borderRadius: 22,
                }}
              >
                {[
                  ["←", "Left arrow", "\x1b[D"],
                  ["↓", "Down arrow", "\x1b[B"],
                  ["↑", "Up arrow", "\x1b[A"],
                  ["→", "Right arrow", "\x1b[C"],
                ].map(([glyph, label, value]) => (
                  <Tap
                    key={label}
                    label={label!}
                    onPress={() => void send(value!)}
                    style={{ width: 44, alignItems: "center" }}
                  >
                    <T>{glyph}</T>
                  </Tap>
                ))}
              </View>
            </ScrollView>
            <View style={{ backgroundColor: colors.raised, borderRadius: 22 }}>
              <TextInput
                underlineColorAndroid="transparent"
                ref={input}
                accessibilityLabel="Terminal keyboard input"
                defaultValue=""
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                smartInsertDelete={false}
                caretHidden
                contextMenuHidden
                submitBehavior="submit"
                onChangeText={(text) => {
                  const previous = keyboardTextRef.current;
                  const data = terminalEdit(previous, text);
                  keyboardTextRef.current = text;
                  if (data) void send(data);
                }}
                onKeyPress={(event) => {
                  if (
                    event.nativeEvent.key === "Backspace" &&
                    !keyboardTextRef.current
                  )
                    void send("\x7f");
                }}
                onSubmitEditing={() => {
                  void send("\r");
                  keyboardTextRef.current = "";
                  input.current?.clear();
                }}
                style={{
                  position: "absolute",
                  width: 44,
                  height: 44,
                  color: "transparent",
                  fontSize: 1,
                }}
              />
              <IconButton
                name={keyboard ? "keyboard.chevron.compact.down" : "keyboard"}
                label={keyboard ? "Hide keyboard" : "Show keyboard"}
                onPress={() => {
                  if (keyboard) {
                    input.current?.blur();
                    Keyboard.dismiss();
                  } else input.current?.focus();
                }}
              />
            </View>
          </View>
        </>
      )}
    </View>
  );
}
