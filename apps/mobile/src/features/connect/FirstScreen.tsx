// What Home shows until a computer lets this phone in (`firstScreenModel.ts`).
import { router, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useState, type ReactNode } from "react";
import { View } from "react-native";
import { connectProblemFor, useConnectDirectory, useReturn, watchForComputer } from "../../state/connectAccount";
import type { ProblemModel } from "../../state/problems";
import { connect, getState, machineHub, phoneConnect } from "../../state/runtime";
import { Button, T } from "../../ui/primitives";
import { fixPress, showProblemToast } from "../../ui/Problem";
import { useTheme } from "../../ui/theme";
import type { FirstScreen } from "./firstScreenModel";
import { GitHubButton, SignInSteps } from "./SignIn";
import { CodeWindow, IconWindow, ProblemStage, ReturnStage, Stage } from "./Stage";

export function FirstScreenView({ screen, problem, machine, code }: { screen: Exclude<FirstScreen, "home">; problem?: ProblemModel; machine?: string; code?: string }) {
  const { colors } = useTheme();
  const back = useReturn();
  switch (screen) {
    case "blank":
      return <View style={{ flex: 1, backgroundColor: colors.background }} />;
    case "welcome":
      // Under the page that finishes the sign-in, and seen before it when the link started the app.
      return back?.at === "looking" ? <ReturnStage /> : <SignInSteps start={(busy) => <Welcome busy={busy} />} />;
    case "no_computer":
      return <NoComputer />;
    case "waiting":
      return (
        <Stage
          title={`Allow this phone on ${machine ?? "your computer"}`}
          body={code ? "Kybern there shows the same code." : undefined}
          window={code ? <CodeWindow code={code} /> : <IconWindow icon="lock" />}
        >
          <SignOut />
        </Stage>
      );
    case "problem":
      return problem!.kind === "connect_removed" ? <SignInSteps start={(busy) => <Blocked problem={problem!} fix={<GitHubButton busy={busy} />} />} /> : <Blocked problem={problem!} fix={<Fix problem={problem!} />} />;
  }
}

const Blocked = ({ problem, fix }: { problem: ProblemModel; fix: ReactNode }) => (
  <ProblemStage problem={problem}>
    {fix}
    <SignOut />
  </ProblemStage>
);
function Fix({ problem }: { problem: ProblemModel }) {
  const action = problem.actions[0] ?? { id: "retry", label: "Try again" };
  return (
    <Button role="prominent" onPress={fixPress(action.id, tryAgain, useRouter())}>
      {action.label}
    </Button>
  );
}

/** A person's tap: past a daily limit, a refusal or a backoff. */
export function tryAgain() {
  phoneConnect().retry();
  void machineHub().set.networkChanged().catch(() => {});
  const { activeId, pairedStatus } = getState();
  if (activeId && pairedStatus !== "open") connect(activeId);
}

function Welcome({ busy }: { busy: boolean }) {
  return (
    <Stage title="Take your agents with you">
      <GitHubButton busy={busy} />
      <Button icon="qrcode.viewfinder" onPress={() => router.push("/scan-pairing")}>
        Scan QR code
      </Button>
      <Button role="plain" onPress={() => router.push("/connect")}>
        Other ways to connect
      </Button>
    </Stage>
  );
}

function NoComputer() {
  const login = useConnectDirectory()?.account.login;
  useFocusEffect(useCallback(() => watchForComputer(), []));
  return (
    <Stage
      title="Open Kybern on your computer"
      body={`Continue with GitHub there${login ? ` as ${login}` : ""}.`}
      window={<IconWindow icon="laptopcomputer" />}
    >
      <SignOut />
    </Stage>
  );
}

/** The way back to the first screen. Nothing is on this phone yet that it would take away. */
function SignOut() {
  const [busy, setBusy] = useState(false);
  const leave = () => {
    setBusy(true);
    phoneConnect()
      .signOut()
      .catch((error) => showProblemToast(connectProblemFor(error, "account"), leave))
      .finally(() => setBusy(false));
  };
  return phoneConnect().account ? (
    <Button role="plain" busy={busy} onPress={leave}>
      Sign out
    </Button>
  ) : null;
}
