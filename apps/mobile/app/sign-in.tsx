// Continue with GitHub from Settings or a problem's button. The first screen has the same steps in place (`app/index.tsx`).
import { router } from "expo-router";
import { useEffect, useRef } from "react";
import { BusyWindow, Stage } from "../src/features/connect/Stage";
import { SignInSteps } from "../src/features/connect/SignIn";
import { startSignIn, useSignIn } from "../src/state/connectAccount";
import { goBack } from "../src/ui/glass/PageChrome";
import { Busy } from "../src/ui/Busy";

export default function SignIn() {
  const { step } = useSignIn();
  const at = useRef<"new" | "begun" | "left">("new");
  useEffect(() => {
    if (at.current === "new") {
      at.current = "begun";
      void startSignIn();
    } else if (at.current === "begun" && step === "idle") router.dismissTo("/");
  }, [step]);
  const leave = () => {
    at.current = "left";
    goBack();
  };
  return <SignInSteps onLeave={leave} start={() => <Stage window={<BusyWindow label="Getting a code"><Busy /></BusyWindow>} />} />;
}
