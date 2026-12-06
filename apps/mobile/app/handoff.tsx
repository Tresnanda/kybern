// A Coordinator's handoff, read-only: opened from the "Context refreshed" row in the conversation.
import { useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import {
  ROTATION_COPY,
  parseHandoff,
  missingHandoffText,
  rotationMeta,
} from "../../../packages/kybern-client/src/rotation";
import { useThread } from "../src/state/runtime";
import { Markdown } from "../src/ui/Markdown";
import { Empty, Page, T } from "../src/ui/primitives";

export default function HandoffSheet() {
  const { threadId = "", rotationId = "" } = useLocalSearchParams<{ threadId: string; rotationId: string }>();
  const { blocks } = useThread(threadId);
  const block = blocks.find((candidate) => candidate.kind === "rotation" && candidate.rotationId === rotationId);
  const rotation = block?.kind === "rotation" ? block : null;
  const missing = rotation?.handoffStatus?.status === "missing";
  const sections = rotation && !missing ? parseHandoff(rotation.handoff) : [];
  return (
    <Page>
      <View style={{ gap: 20 }}>
        {!rotation ? (
          <Empty title="Handoff not found" detail="It may be on an older page of this conversation." />
        ) : (
          <>
            <View style={{ gap: 4 }}>
              <T variant="caption" tone="secondary">
                {rotationMeta(rotation)}
              </T>
              {rotation.edited && (
                <T variant="caption" tone="muted">
                  {ROTATION_COPY.edited}
                </T>
              )}
            </View>
            {missing ? (
              <T variant="body" tone="secondary" selectable>
                {missingHandoffText(rotation.handoffStatus)}
              </T>
            ) : (
              sections.map((section, index) => (
                <View key={`${index}:${section.heading}`} style={{ gap: 4 }}>
                  {!!section.label && (
                    <T variant="caption" tone="secondary" style={{ fontWeight: "500" }}>
                      {section.label}
                    </T>
                  )}
                  <Markdown text={section.none ? "None" : section.body} />
                </View>
              ))
            )}
          </>
        )}
      </View>
    </Page>
  );
}
