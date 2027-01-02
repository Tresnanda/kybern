// `https://connect.usekybern.dev/c#…`: a computer's code, from this app's scanner or the phone's own camera. The link
// itself is kept in `connectAccount.ts`; here the phone joins, and goes to its threads.
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { connectCode } from "../../../packages/kybern-client/src/connect/errors";
import type { ConnectLink } from "../../../packages/kybern-client/src/connect/link";
import { BusyWindow, IconWindow, ProblemStage, Stage } from "../src/features/connect/Stage";
import { usePageSettled } from "../src/navigation/PageSettled";
import { connectProblemFor, joinByLink, linkMeaning, useHandedLink } from "../src/state/connectAccount";
import { otherAccountProblem, type ProblemModel } from "../src/state/problems";
import { phoneConnect } from "../src/state/runtime";
import { Busy } from "../src/ui/Busy";
import { haptics } from "../src/ui/haptics";
import { Button } from "../src/ui/primitives";

type Step = { at: "looking" } | { at: "asking" } | { at: "joining" } | { at: "done" } | { at: "failed"; problem: ProblemModel };
const home = () => router.dismissTo("/");

export default function OpenLink() {
  const { link, source } = useHandedLink();
  const [step, setStep] = useState<Step>({ at: "looking" });
  const failed = (link: ConnectLink, error: unknown) =>
    setStep({ at: "failed", problem: connectCode(error) === "id_taken" && phoneConnect().account ? elsewhere(link) : connectProblemFor(error, "link", link.name) });
  const join = async (link: ConnectLink) => {
    setStep({ at: "joining" });
    try {
      await joinByLink(link);
      haptics.success();
      setStep({ at: "done" });
    } catch (error) {
      failed(link, error);
    }
  };
  const look = async (link: ConnectLink) => {
    setStep({ at: "looking" });
    try {
      const meaning = await linkMeaning(link);
      if (meaning === "elsewhere") setStep({ at: "failed", problem: elsewhere(link) });
      else if (meaning === "here") setStep({ at: "done" });
      // Any web page can open a link, and would otherwise sign this phone in to a stranger's account.
      else if (source === "opened") setStep({ at: "asking" });
      else await join(link);
    } catch (error) {
      failed(link, error);
    }
  };
  useEffect(() => {
    if (link) void look(link);
  }, [link]);
  // Leaving a page that still slides in is ignored: a computer that is here already would leave the phone on this one.
  const settled = usePageSettled();
  useEffect(() => {
    if (step.at === "done" && settled) home();
  }, [step, settled]);

  if (!link || step.at === "failed") {
    const problem = step.at === "failed" && link ? step.problem : UNREADABLE;
    return (
      <ProblemStage problem={problem}>
        {problem.kind === "connect_offline" ? (
          // Only the network is worth a second try with the same code.
          <Button role="prominent" onPress={() => void look(link!)}>
            Try again
          </Button>
        ) : problem.kind === "conflict" && problem.actions[0]?.id === "connect_settings" ? (
          <Button role="prominent" onPress={() => router.replace({ pathname: "/settings-detail", params: { category: "connect" } })}>
            {problem.actions[0].label}
          </Button>
        ) : (
          <Button role="prominent" icon="qrcode.viewfinder" onPress={() => router.replace("/scan-pairing")}>
            Scan again
          </Button>
        )}
        <Button role="plain" onPress={home}>
          Cancel
        </Button>
      </ProblemStage>
    );
  }
  if (step.at === "asking")
    return (
      <Stage title={`Connect to ${link.name}?`} window={<IconWindow icon="laptopcomputer" />}>
        <Button role="prominent" onPress={() => void join(link)}>
          Connect
        </Button>
        <Button role="plain" onPress={home}>
          Cancel
        </Button>
      </Stage>
    );
  return <Stage title={step.at === "looking" ? undefined : `Connecting to ${link.name}`} window={<BusyWindow label="Connecting"><Busy /></BusyWindow>} />;
}

const elsewhere = (link: ConnectLink) => otherAccountProblem(link.name, phoneConnect().directory?.account.login);

const UNREADABLE: ProblemModel = {
  kind: "invalid_input",
  tone: "warning",
  icon: "qrcode.viewfinder",
  title: "This code can’t be read",
  body: "Show a new one in Kybern on your computer, then scan that.",
  actions: [],
  detail: "",
};
