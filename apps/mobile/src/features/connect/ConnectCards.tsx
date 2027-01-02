// What an account's other devices need from this phone: one that waits to be let in, a computer that waits to be added,
// and one that just signed in.
import { usePathname, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import type { ConnectKind } from "../../../../../packages/kybern-client/src/types";
import { connectProblemFor } from "../../state/connectAccount";
import { decideDevice, markSeen, removeFromAccount, useConnectNews } from "../../state/connectStatus";
import type { JoinedEntry, WaitingDevice } from "../../state/connectStatusModel";
import type { ProblemModel } from "../../state/problems";
import { confirm } from "../../ui/Alert";
import { haptics } from "../../ui/haptics";
import { Button, ErrorBanner, T } from "../../ui/primitives";
import { radius, space, useTheme } from "../../ui/theme";
import { showToast } from "../../ui/Toast";
import { RequestCardShell, RequestHeader } from "../RequestCards";

/** The waiting devices first: they hold someone up. Of those that signed in, one at a time. */
export function ConnectCards({ joined = true }: { joined?: boolean }) {
  const news = useConnectNews();
  const arrivals = joined ? news.joined.slice(0, 1) : [];
  if (!news.waiting.length && !arrivals.length) return null;
  return (
    <View style={{ gap: space.md, marginBottom: space.xl }}>
      {news.waiting.map((device) => (
        <WaitingCard key={`${device.device_id} ${device.code}`} device={device} />
      ))}
      {arrivals.map((entry) => (
        <JoinedCard key={entry.id} entry={entry} />
      ))}
    </View>
  );
}

function useWork() {
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<{ problem: ProblemModel; again: () => void } | null>(null);
  const run = (name: string, work: () => Promise<unknown>) => {
    setBusy(name);
    setFailed(null);
    work()
      .then(haptics.success, (error) => setFailed({ problem: connectProblemFor(error, "account"), again: () => run(name, work) }))
      .finally(() => setBusy(undefined));
  };
  return { busy, run, error: failed && <ErrorBanner error={failed.problem} onRetry={failed.again} /> };
}

function WaitingCard({ device }: { device: WaitingDevice }) {
  const { colors } = useTheme();
  const { busy, run, error } = useWork();
  const [title, meta, no, yes] =
    device.kind === "join"
      ? [`Add ${device.name}?`, "Add it only if it shows this code.", "Don’t add", "Add computer"]
      : [`Allow ${device.name}?`, "Allow it only if it shows this code.", "Don’t allow", "Allow"];
  return (
    <RequestCardShell>
      <RequestHeader title={title} meta={meta} />
      <View accessible accessibilityLabel={`Code ${[...device.code].join(" ")}`} style={{ alignItems: "center", paddingVertical: space.lg, borderRadius: radius.md, backgroundColor: colors.raised }}>
        <T variant="title" style={{ letterSpacing: 4, fontVariant: ["tabular-nums"] }}>
          {device.code}
        </T>
      </View>
      {error}
      <Choice
        quiet={{ title: no, label: `${no} ${device.name}`, busy: busy === "no", onPress: () => run("no", () => decideDevice(device, false)) }}
        main={{ title: yes, label: `${yes} ${device.name}`, busy: busy === "yes", onPress: () => run("yes", () => decideDevice(device, true)) }}
        disabled={!!busy}
      />
    </RequestCardShell>
  );
}

function JoinedCard({ entry }: { entry: JoinedEntry }) {
  const { busy, run, error } = useWork();
  const remove = () =>
    run("remove", async () => {
      await removeFromAccount(entry.kind, entry.id);
      await markSeen(entry).catch(() => {});
    });
  return (
    <RequestCardShell>
      <RequestHeader title={`${entry.name} signed in`} />
      {error}
      <Choice
        quiet={{
          title: "Remove",
          label: `Remove ${entry.name}`,
          busy: busy === "remove",
          onPress: () => confirmRemoval(entry.kind, entry.name, remove),
        }}
        main={{ title: "Keep", label: `Keep ${entry.name}`, busy: busy === "keep", onPress: () => run("keep", () => markSeen(entry)) }}
        disabled={!!busy}
      />
    </RequestCardShell>
  );
}
export const confirmRemoval = (kind: ConnectKind, name: string, onConfirm: () => void) =>
  confirm({
    title: `Remove ${name}?`,
    message: kind === "device" ? "It loses access to all your computers, on every network." : "It leaves your account, and your devices can’t reach it through Kybern Connect. Its threads stay on it.",
    confirm: kind === "device" ? "Remove device" : "Remove computer",
    onConfirm,
  });

type Answer = { title: string; label?: string; busy?: boolean; onPress: () => void };
/** Two answers side by side; under each other when large text needs the width. */
export function Choice({ quiet, main, disabled }: { quiet: Answer; main: Answer; disabled?: boolean }) {
  const { fontScale } = useWindowDimensions();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap-reverse", gap: space.sm }}>
      {[quiet, main].map((answer) => (
        <View key={answer.title} style={{ flexGrow: 1, flexBasis: 120 * fontScale }}>
          <Button size="medium" role={answer === main ? "prominent" : "tinted"} label={answer.label} busy={answer.busy} disabled={disabled} onPress={answer.onPress}>
            {answer.title}
          </Button>
        </View>
      ))}
    </View>
  );
}

/** Mounted once in the root layout: a device that starts waiting while the person is elsewhere in the app. */
export function ConnectRequests() {
  const { waiting } = useConnectNews();
  const router = useRouter();
  const pathname = usePathname();
  const told = useRef(new Set<string>());
  useEffect(() => {
    for (const device of waiting) {
      const key = `${device.device_id} ${device.code}`;
      if (told.current.has(key)) continue;
      told.current.add(key);
      // The card stands there itself, or where the page leads that finishes this phone's sign-in.
      if (["/", "/back", "/settings-detail"].includes(pathname)) continue;
      showToast(device.kind === "join" ? `Computer ${device.name} wants to be added` : `${device.name} wants to connect`, { title: "Show", label: "Show the request", onPress: () => router.dismissTo("/") }, 8000);
    }
  }, [waiting]);
  return null;
}
