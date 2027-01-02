// Continue with GitHub: the browser, and back. `Welcome` is the first screen; `/sign-in` is the same from Settings.
import type { ReactNode } from "react";
import { cancelSignIn, openSignInPage, startSignIn, useSignIn } from "../../state/connectAccount";
import { GitHubMark } from "../../ui/GitHubMark";
import { Button } from "../../ui/primitives";
import { IconWindow, ProblemStage, Stage } from "./Stage";

export const GitHubButton = ({ busy, label = "Continue with GitHub", onPress }: { busy?: boolean; label?: string; onPress?: () => void }) => (
  <Button
    role="prominent"
    busy={busy}
    mark={(color) => <GitHubMark color={color} />}
    onPress={() => {
      void startSignIn();
      onPress?.();
    }}
  >
    {label}
  </Button>
);

/** The steps after "Continue with GitHub", or `start` before them. `onLeave`: the person gave up. */
export function SignInSteps({ start, onLeave }: { start: (busy: boolean) => ReactNode; onLeave?: () => void }) {
  const state = useSignIn();
  const leave = () => {
    onLeave?.();
    cancelSignIn();
  };
  if (state.step === "browser")
    return (
      <Stage title="Finish in your browser" window={<IconWindow icon="globe" />}>
        <Button onPress={openSignInPage}>Open browser again</Button>
        <Button role="plain" onPress={leave}>
          Cancel
        </Button>
      </Stage>
    );
  if (state.step === "failed")
    return (
      <ProblemStage problem={state.problem}>
        <GitHubButton label="Try again" />
        <Button role="plain" onPress={leave}>
          Cancel
        </Button>
      </ProblemStage>
    );
  return start(state.step === "starting");
}
