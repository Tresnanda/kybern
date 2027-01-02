// `https://connect.usekybern.dev/c#…`: a computer's code, from this app's scanner or the phone's own camera. The link
// itself is kept in `connectAccount.ts`; here the phone joins, and goes to its threads.
import { router } from "expo-router";
import { useEffect, useState } from "react";
import type { ConnectLink } from "../../../packages/kybern-client/src/connect/link";
import { BusyWindow, ProblemStage, Stage } from "../src/features/connect/Stage";
import { usePageSettled } from "../src/navigation/PageSettled";
import { connectProblemFor, joinByLink, linkMeaning, useConnectDirectory, useHandedLink } from "../src/state/connectAccount";
import type { ProblemModel } from "../src/state/problems";
import { Busy } from "../src/ui/Busy";
import { haptics } from "../src/ui/haptics";
import { Button } from "../src/ui/primitives";

const home = () => router.dismissTo("/");

export default function OpenLink() {
  const handed = useHandedLink();
  const login = useConnectDirectory()?.account.login;
  const [problem, setProblem] = useState<ProblemModel | null>(null);
  const [other, setOther] = useState<ConnectLink | null>(null);
  const [done, setDone] = useState(false);
  const link = handed?.link;
  const join = async (link: ConnectLink, leave = false) => {
    setOther(null);
    setProblem(null);
    try {
      if (!leave) {
        const meaning = await linkMeaning(link);
        if (meaning === "other_account") return setOther(link);
        if (meaning === "here") return setDone(true);
      }
      await joinByLink(link, leave);
      haptics.success();
      setDone(true);
    } catch (error) {
      setProblem(connectProblemFor(error, "link", link.name));
    }
  };
  useEffect(() => {
    setDone(false);
    if (link) void join(link);
  }, [link]);
  // Leaving a page that still slides in is ignored: a computer that is here already would leave the phone on this one.
  const settled = usePageSettled();
  useEffect(() => {
    if (done && settled) home();
  }, [done, settled]);

  if (other)
    return (
      <Stage title={`${other.name} is on another account`} body={`To reach it, this phone has to leave ${login ?? "its account"} and the computers there.`}>
        <Button role="prominent" onPress={() => void join(other, true)}>
          Switch account
        </Button>
        <Button role="plain" onPress={home}>
          Cancel
        </Button>
      </Stage>
    );
  if (problem || !link)
    return (
      <ProblemStage problem={problem ?? UNREADABLE}>
        {/* Only the network is worth a second try with the same code. */}
        {problem?.kind === "connect_offline" ? (
          <Button role="prominent" onPress={() => void join(link!)}>
            Try again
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
  return <Stage title={`Connecting to ${link.name}`} window={<BusyWindow label="Connecting"><Busy /></BusyWindow>} />;
}

const UNREADABLE: ProblemModel = {
  kind: "invalid_input",
  tone: "warning",
  icon: "qrcode.viewfinder",
  title: "This code can’t be read",
  body: "Show a new one in Kybern on your computer, then scan that.",
  actions: [],
  detail: "",
};
