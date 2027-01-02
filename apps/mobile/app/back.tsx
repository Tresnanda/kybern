// `https://connect.usekybern.dev/c/back?…`: the browser is done with GitHub and hands the sign-in back. The link itself stays
// in `connectReturn.ts`. Anybody can send such a link, so one that isn't this phone's own changes nothing.
import { router } from "expo-router";
import { useEffect } from "react";
import { GitHubButton, SignInSteps } from "../src/features/connect/SignIn";
import { BusyWindow, IconWindow, ProblemStage, Stage } from "../src/features/connect/Stage";
import { usePageSettled } from "../src/navigation/PageSettled";
import { cancelSignIn, connectProblemFor, lookAtReturn, useReturn, useSignIn } from "../src/state/connectAccount";
import { Busy } from "../src/ui/Busy";
import { goBack } from "../src/ui/glass/PageChrome";
import { Button } from "../src/ui/primitives";

const NOTHING = { at: "done", ours: false } as const;
const home = () => router.dismissTo("/");
const Waiting = ({ title }: { title?: string }) => <Stage title={title} window={<BusyWindow label="Signing in"><Busy /></BusyWindow>} />;

export default function Back() {
  const state = useReturn() ?? NOTHING;
  useEffect(() => {
    if (state.at === "looking") lookAtReturn();
  }, [state]);
  const settled = usePageSettled();
  const done = state.at === "done";
  useEffect(() => {
    if (done && settled) home();
  }, [done, settled]);

  // A new sign-in goes on right here. Android opens the browser at once, and a change of pages would stand still behind it.
  const { step } = useSignIn();
  if (step !== "idle" && (state.at === "over" || (state.at === "failed" && !state.again))) return <SignInSteps onLeave={home} start={() => <Waiting />} />;

  const cancel = (
    <Button
      role="plain"
      onPress={() => {
        cancelSignIn();
        home();
      }}
    >
      Cancel
    </Button>
  );
  switch (state.at) {
    case "not_mine":
      return (
        <Stage title="This sign-in wasn’t started on this phone" body="Nothing was added." window={<IconWindow icon="iphone" />}>
          <Button role="prominent" onPress={goBack}>
            Close
          </Button>
        </Stage>
      );
    case "over":
      return (
        <Stage title="This sign-in has ended" body="Nothing was added." window={<IconWindow icon="clock" />}>
          <GitHubButton />
          {cancel}
        </Stage>
      );
    case "failed":
      return (
        <ProblemStage problem={connectProblemFor(state.error, "sign_in")}>
          {state.again ? (
            <Button role="prominent" onPress={lookAtReturn}>
              Try again
            </Button>
          ) : (
            <GitHubButton label="Try again" />
          )}
          {cancel}
        </ProblemStage>
      );
    default:
      return <Waiting title={state.ours ? "Signing in" : undefined} />;
  }
}
