// Continue with GitHub: the code, the browser, and back. `Welcome` is the first screen; `/sign-in` is the same from Settings.
import type { ReactNode } from "react";
import { cancelSignIn, openSignInPage, startSignIn, useSignIn } from "../../state/connectAccount";
import { GitHubMark } from "../../ui/GitHubMark";
import { Button } from "../../ui/primitives";
import { CodeWindow, ProblemStage, Stage } from "./Stage";

export const GitHubButton = ({ busy, label = "Continue with GitHub" }: { busy?: boolean; label?: string }) => (
  <Button role="prominent" busy={busy} mark={(color) => <GitHubMark color={color} />} onPress={() => void startSignIn()}>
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
      <Stage title="Continue in your browser" body="Make sure the page shows this code." window={<CodeWindow code={state.code} />}>
        <Button onPress={openSignInPage}>Open page</Button>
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
