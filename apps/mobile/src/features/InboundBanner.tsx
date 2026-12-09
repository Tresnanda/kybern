// The strip an inbound thread shows above its locked composer: the record this computer keeps of the Kybern tool calls
// an agent on another machine made here (`orchestrator/inbound.rs`). It has no agent to message, so the strip offers
// the thread that made the calls instead.
import { useRouter } from "expo-router";
import { View } from "react-native";
import { friendlyMachineName } from "../../../../packages/kybern-client/src/forkMachine";
import type { Thread } from "../state/protocol";
import { T, Tap } from "../ui/primitives";
import { space } from "../ui/theme";

export function InboundBanner({ thread }: { thread?: Thread | null }) {
  const router = useRouter();
  const info = thread?.inbound;
  if (!thread || !info) return null;
  const machine = friendlyMachineName(thread.origin?.machine_name) || "another machine";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 }}>
      <T variant="footnote" style={{ flex: 1 }} numberOfLines={2}>
        {`This thread records tool calls from ${machine}`}
      </T>
      <Tap
        label="Open the calling thread"
        onPress={() => router.push({ pathname: "/thread/[id]", params: { id: info.thread_id } })}
        style={{ minHeight: 36, justifyContent: "center" }}
      >
        <T variant="footnote" tone="accent">
          Open the calling thread
        </T>
      </Tap>
    </View>
  );
}
