// Development-only gallery of Kybern UI blocks: the shared fixtures drawn by the mobile renderer through the native
// sandbox, a block streamed in part by part, and the sandbox's numbers. Open it with `kybern://dev-ui` (optionally
// `?fixture=runs-chart` for one block, `&stream=1` to start streaming, `&bare=1` for the block alone, `&w=320` for a
// column of that width). `DEV_BLOCKS` adds what the shared fixtures leave out. Release builds redirect home.
//
// `?sheet=<url>` is a contact sheet: a JSON file served from anywhere (`{ "columns": [[{ "name", "source", "w" }]],
// "dark": true }`), several blocks or several widths of one beside each other, `&y=` scrolled to a place. With a large
// `adb shell wm size` one screenshot shows them all.
import { Redirect, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";
import type { UiHostAction } from "../../../packages/kybern-client/src/ui/contract.ts";
import { UI_FIXTURES } from "../../../packages/kybern-client/src/ui/fixtures/index.ts";
import { uiFixturePicture } from "../../../packages/kybern-client/src/ui/fixtures/pictures.ts";
import { mobileUiSandbox, uiSandboxEngine } from "../modules/kybern-ui-sandbox";
import { DEV_BLOCKS } from "../src/kui/devBlocks";
import { createMobileUiSession, type MobileUiSession } from "../src/kui/engine";
import { UiBlockView } from "../src/kui/UiBlock";
import { Button, T } from "../src/ui/primitives";
import { Segmented } from "../src/ui/Segmented";
import { showToast } from "../src/ui/Toast";
import { useTheme, type Appearance } from "../src/ui/theme";

/** The fixtures' pictures, drawn once each. */
const drawn = new Map<string, string | null>();
function fixturePicture(src: string): string | null {
  if (!drawn.has(src)) {
    const bytes = uiFixturePicture(src);
    let text = "";
    if (bytes) for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
    drawn.set(src, bytes ? `data:image/png;base64,${btoa(text)}` : null);
  }
  return drawn.get(src)!;
}

type Timing = { name: string; ms: number };

/** The gallery's host: a reply shows what it would send instead of sending it. */
function galleryAct(action: UiHostAction) {
  if (action.kind === "reply") showToast(`Reply: ${action.label ?? action.text}`);
  else if (action.kind === "copy") showToast("Copied");
  else showToast(`Open ${action.target.kind}`);
}

function useGallerySession(source: string, onReady: (ms: number) => void, dark: boolean, width: number): MobileUiSession {
  const env = useRef({ dark, reducedMotion: false, width });
  env.current = { dark, reducedMotion: false, width };
  const session = useMemo(() => createMobileUiSession({ act: galleryAct, environment: () => env.current }), []);
  useEffect(() => {
    const started = Date.now();
    let reported = false;
    const stop = session.subscribe((state) => {
      if (!reported && state.status !== "streaming") {
        reported = true;
        onReady(Date.now() - started);
      }
    });
    session.update(source, true);
    return () => {
      stop();
    };
  }, [session, source]);
  useEffect(() => () => session.dispose(), [session]);
  return session;
}

function FixtureBlock({ name, source, width, bare, onReady }: { name: string; source: string; width: number; bare: boolean; onReady: (t: Timing) => void }) {
  const { dark } = useTheme();
  const session = useGallerySession(source, (ms) => onReady({ name, ms }), dark, width);
  return (
    <View style={{ gap: 12, width }}>
      {bare ? null : (
        <T variant="footnote" tone="muted">
          {name}
        </T>
      )}
      <UiBlockView session={session} source={source} width={width} threadId={null} interactive act={galleryAct} picture={fixturePicture} />
    </View>
  );
}

/** A fixture fed to its session a few characters at a time, as a reply streams. */
function StreamedBlock({ source, width, autostart }: { source: string; width: number; autostart: boolean }) {
  const { dark } = useTheme();
  const env = useRef({ dark, reducedMotion: false, width });
  const [run, setRun] = useState(autostart ? 1 : 0);
  const [shown, setShown] = useState(0);
  const session = useMemo(() => createMobileUiSession({ act: galleryAct, environment: () => env.current }), [run]);
  useEffect(() => () => session.dispose(), [session]);
  useEffect(() => {
    if (!run) return;
    let at = 0;
    const timer = setInterval(() => {
      at = Math.min(source.length, at + 24);
      setShown(at);
      session.update(source.slice(0, at), at >= source.length);
      if (at >= source.length) clearInterval(timer);
    }, 60);
    return () => clearInterval(timer);
  }, [session, run, source]);
  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <T variant="footnote" tone="muted">{`Streamed · ${shown} of ${source.length} characters`}</T>
        <Button role="tinted" size="small" onPress={() => setRun((n) => n + 1)}>
          Stream again
        </Button>
      </View>
      <UiBlockView key={run} live session={session} source={source.slice(0, shown)} width={width} threadId={null} interactive act={galleryAct} picture={fixturePicture} />
    </View>
  );
}

/** One block on its own after the gallery settles: create → first draw, then 20 reader events (median). */
async function measureOne(source: string): Promise<{ cold: number; event: number }> {
  const session = createMobileUiSession({ act() {}, environment: () => ({ dark: false, reducedMotion: false, width: 360 }) });
  const next = () => new Promise<void>((resolve) => {
    const stop = session.subscribe(() => {
      stop();
      resolve();
    });
  });
  const started = Date.now();
  await new Promise<void>((resolve) => {
    const stop = session.subscribe((state) => {
      if (state.status === "streaming") return;
      stop();
      resolve();
    });
    session.update(source, true);
  });
  const cold = Date.now() - started;
  const chart = session.state().nodes.find((n) => n.kind === "element" && n.type === "Chart");
  const handler = chart && chart.kind === "element" ? (chart.props.onSelect as { $handler?: string } | undefined)?.$handler : undefined;
  const times: number[] = [];
  for (let i = 0; handler && i < 20; i++) {
    const t = performance.now();
    const done = next();
    session.dispatch(handler, [i % 5]);
    await done;
    times.push(performance.now() - t);
  }
  session.dispose();
  times.sort((a, b) => a - b);
  return { cold, event: times.length ? Math.round(times[10]! * 10) / 10 : 0 };
}

type SheetFile = { columns: { name: string; source: string; w: number }[][]; dark?: boolean };

/** Blocks side by side, each at the width of a reply it stands for. */
function ContactSheet({ url, y }: { url: string; y: number }) {
  const { colors, setAppearance } = useTheme();
  const [file, setFile] = useState<(SheetFile & { url: string }) | null>(null);
  const scroller = useRef<ScrollView>(null);
  useEffect(() => {
    void fetch(url)
      .then((answer) => answer.json() as Promise<SheetFile>)
      .then((next) => {
        setAppearance(next.dark === false ? "light" : "dark");
        setFile({ ...next, url });
      })
      .catch(() => setFile({ columns: [], url }));
  }, [url]);
  useEffect(() => scroller.current?.scrollTo({ y, animated: false }), [y, file]);
  return (
    <ScrollView ref={scroller} style={{ backgroundColor: colors.background }} contentContainerStyle={{ flexDirection: "row", gap: 24, padding: 16, paddingBottom: 1200 }}>
      {file?.columns.map((column, i) => (
        <View key={`${file.url}:${i}`} style={{ gap: 24 }}>
          {column.map((block, k) => (
            <View key={k} style={{ gap: 6 }}>
              <T variant="caption" tone="accent" numberOfLines={1} maxFontSizeMultiplier={1} style={{ width: block.w }}>{`${block.name} · ${block.w}`}</T>
              <FixtureBlock name={block.name} source={block.source} width={block.w} bare onReady={() => {}} />
            </View>
          ))}
        </View>
      ))}
    </ScrollView>
  );
}

export default function DevUi() {
  const { sheet, y } = useLocalSearchParams<{ sheet?: string; y?: string }>();
  if (!__DEV__) return <Redirect href="/" />;
  return sheet ? <ContactSheet url={sheet} y={Number(y) || 0} /> : <Gallery />;
}

function Gallery() {
  const { fixture, stream, bare, w } = useLocalSearchParams<{ fixture?: string; stream?: string; bare?: string; w?: string }>();
  const window = useWindowDimensions();
  const [column, setColumn] = useState(0);
  const width = Number(w) || Math.min(760, column || window.width) - 48;
  const { colors, appearance, setAppearance } = useTheme();
  const [timings, setTimings] = useState<Timing[]>([]);
  const [memory, setMemory] = useState("");
  const [one, setOne] = useState<{ cold: number; event: number } | null>(null);
  const all = [...UI_FIXTURES, ...DEV_BLOCKS];
  const shown = all.filter((f) => !fixture || f.name === fixture);
  useEffect(() => {
    if (bare || stream || timings.length < shown.length) return;
    void mobileUiSandbox()
      .memory()
      .then((list) => {
        const used = list.map((m) => m.used);
        const peak = list.map((m) => m.peak);
        const text = list.length
          ? `${list.length} realms · ${Math.round(used.reduce((a, b) => a + b, 0) / list.length / 1024)} KiB each now, ${Math.round(Math.max(...peak) / 1024)} KiB peak`
          : "";
        setMemory(text);
        return measureOne(UI_FIXTURES[0]!.source).then((one) => {
          setOne(one);
          console.log(`[kybern-ui] ${JSON.stringify({ engine: uiSandboxEngine(), alone: one, gallery: timings, memory: list })}`);
        });
      });
  }, [timings.length, shown.length]);
  const sorted = [...timings].sort((a, b) => a.ms - b.ms);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)]!.ms : 0;
  return (
    <>
      <Stack.Screen options={{ title: "Kybern UI" }} />
      <ScrollView onLayout={(e) => setColumn(Math.round(e.nativeEvent.layout.width))} style={{ backgroundColor: colors.background }} contentContainerStyle={{ padding: 24, gap: 36, paddingBottom: 80 }}>
        {bare ? null : <View style={{ gap: 12 }}>
          <Segmented<Appearance>
            label="Appearance"
            value={appearance}
            onChange={setAppearance}
            options={[
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
              { value: "system", label: "System" },
            ]}
          />
          <T variant="footnote" tone="secondary">
            {`${uiSandboxEngine() ?? "No sandbox in this build"}${timings.length ? ` · all ${shown.length} drawn in ${sorted.at(-1)!.ms} ms (median ${median})` : ""}${one ? ` · one block alone ${one.cold} ms, an event ${one.event} ms` : ""}${memory ? ` · ${memory}` : ""}`}
          </T>
        </View>}
        {!fixture || stream ? <StreamedBlock width={width} source={(all.find((f) => f.name === (fixture ?? "weather-compare")) ?? all[0]!).source} autostart={!!stream} /> : null}
        {stream ? null : shown.map((f) => (
          <FixtureBlock key={f.name} name={f.name} source={f.source} width={width} bare={!!bare} onReady={(t) => setTimings((list) => [...list, t])} />
        ))}
      </ScrollView>
    </>
  );
}
