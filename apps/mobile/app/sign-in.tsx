// Continue with GitHub from Settings or a problem's button. The first screen has the same steps in place (`app/index.tsx`).
import { router, useFocusEffect } from "expo-router";
import { useCallback, useRef } from "react";
import { BusyWindow, Stage } from "../src/features/connect/Stage";
import { SignInSteps } from "../src/features/connect/SignIn";
import { startSignIn, useSignIn } from "../src/state/connectAccount";
import { goBack } from "../src/ui/glass/PageChrome";
import { Busy } from "../src/ui/Busy";

export default function SignIn() {
  const { step } = useSignIn();
  const at = useRef<"new" | "begun" | "left">("new");
  // Only while it is in front: the page the browser came back to (`/back`) leaves for both.
  useFocusEffect(
    useCallback(() => {
      if (at.current === "new") {
        at.current = "begun";
        void startSignIn();
      } else if (at.current === "begun" && step === "idle") router.dismissTo("/");
    }, [step]),
  );
  const leave = () => {
    at.current = "left";
    goBack();
  };
  return <SignInSteps onLeave={leave} start={() => <Stage window={<BusyWindow label="Getting a code"><Busy /></BusyWindow>} />} />;
}
