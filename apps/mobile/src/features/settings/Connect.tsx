// Settings → Kybern Connect: the account, its computers and devices, and leaving it.
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { lastSeenText } from "../../machines/labels";
import { connectProblemFor, useConnectDirectory, useConnectRemoved } from "../../state/connectAccount";
import { setRequireApproval, useConnectNews } from "../../state/connectStatus";
import { problemModel, type ProblemModel } from "../../state/problems";
import { machineHub, phoneConnect } from "../../state/runtime";
import { ConnectError } from "../../../../../packages/kybern-client/src/connect/errors";
import { confirm } from "../../ui/Alert";
import { GitHubMark } from "../../ui/GitHubMark";
import { ListRow } from "../../ui/List";
import { Button, Empty, ErrorBanner } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";
import { ConnectCards } from "../connect/ConnectCards";
import { Section, ToggleRow } from "./common";

export function ConnectSettings() {
  const { colors } = useTheme();
  const directory = useConnectDirectory();
  const removed = useConnectRemoved();
  const news = useConnectNews();
  const [failed, setFailed] = useState<{ problem: ProblemModel; again: () => void } | null>(null);
  const [wanted, setWanted] = useState<boolean>();
  useFocusEffect(useCallback(() => void phoneConnect().refresh().catch(() => {}), []));
  if (!directory)
    return (
      <Empty
        icon="point.topleft.down.to.point.bottomright.curvepath"
        title="Reach your computers from anywhere"
        detail="What you send is encrypted between your devices."
        action={
          <Button role="prominent" mark={(color) => <GitHubMark color={color} />} onPress={() => router.push("/sign-in")}>
            Continue with GitHub
          </Button>
        }
      />
    );
  const me = phoneConnect().deviceId;
  const run = (work: () => Promise<unknown>) => {
    setFailed(null);
    return work().catch((error) => setFailed({ problem: connectProblemFor(error, "account"), again: () => void run(work) }));
  };
  const signOut = () =>
    confirm({
      title: "Sign out on this phone?",
      message: "It loses access to your computers, except ones you paired with a code. Your threads stay on them.",
      confirm: "Sign out",
      onConfirm: () => void run(() => phoneConnect().signOut()),
    });
  const deleteAccount = () =>
    confirm({
      title: "Delete your Kybern Connect account?",
      message: `Kybern Connect deletes what it keeps about ${directory.account.login}, and your phones lose access to all your computers. Your projects and threads stay on them.`,
      confirm: "Delete account",
      onConfirm: () => void run(() => phoneConnect().deleteAccount()),
    });
  const approval = (on: boolean) => {
    setWanted(on);
    void run(() => setRequireApproval(on)).then(() => setWanted(undefined));
  };
  const host = news.problem;
  const devices = [...directory.devices].sort((a, b) => Number(b.id === me) - Number(a.id === me) || b.last_active_at.localeCompare(a.last_active_at));
  const computers = [...directory.machines].sort((a, b) => Number(b.online) - Number(a.online) || b.last_active_at.localeCompare(a.last_active_at));
  return (
    <>
      <ErrorBanner error={failed?.problem} onRetry={failed?.again} />
      {removed ? (
        <ErrorBanner error={problemModel(new ConnectError("removed"), { action: "reach your computers" })} />
      ) : host ? (
        <ErrorBanner error={problemModel({ data: { problem: host.problem } }, { action: "reach your computers", machine: machineHub().set.displayName(host.machineId) })} onRetry={() => void run(() => machineHub().clientFor(host.machineId).call("connect.set", { try_again: true }))} />
      ) : null}
      <ConnectCards joined={false} />
      <Section>
        <ListRow title={directory.account.login} titleLines={2} leading={<GitHubMark size={21} color={colors.ink} />} label={`Signed in with GitHub as ${directory.account.login}`} />
      </Section>
      {computers.length ? (
        <Section title="Computers">
          {computers.map((machine) => (
            <ListRow
              key={machine.id}
              title={machine.name}
              titleLines={2}
              subtitle={machine.online ? "Online" : `Last active ${lastSeenText(Date.parse(machine.last_active_at))}`}
              leading="laptopcomputer"
              chevron
              onPress={() => router.push({ pathname: "/machine/[id]", params: { id: machine.id } })}
            />
          ))}
        </Section>
      ) : null}
      <Section title="Devices">
        {devices.map((device) =>
          device.id === me ? (
            <ListRow key={device.id} title={device.name} titleLines={2} subtitle="This phone" leading="iphone" />
          ) : (
            <ListRow
              key={device.id}
              title={device.name}
              titleLines={2}
              subtitle={`Last active ${lastSeenText(Date.parse(device.last_active_at))}`}
              leading="iphone"
              chevron
              onPress={() => router.push({ pathname: "/connect-device", params: { id: device.id } })}
            />
          ),
        )}
        {news.requireApproval === undefined ? null : (
          <ToggleRow title="Require approval for new devices" value={wanted ?? news.requireApproval} disabled={wanted !== undefined} leading="checkmark.shield" onChange={approval} />
        )}
      </Section>
      <Section>
        <ListRow title="Sign out" leading="arrow.right" onPress={signOut} />
        <ListRow title="Delete account" leading="trash" destructive onPress={deleteAccount} />
      </Section>
    </>
  );
}
