import { useLocalSearchParams } from "expo-router";
import { IntegrationsSettings } from "../src/features/settings/Integrations";
import type { ProviderKind } from "../src/state/protocol";
import { useApp, useThread } from "../src/state/runtime";
import { ChromePage, PageChrome } from "../src/features/PageChrome";

export default function Integrations() {
  const params = useLocalSearchParams<{ threadId?: string; projectId?: string; provider?: string }>();
  const app = useApp();
  const snapshot = useThread(params.threadId ?? "");
  const thread = app.threads.find((t) => t.id === params.threadId) ?? snapshot.thread ?? undefined;
  return (
    <PageChrome title={"Connectors and plugins"}>
        <ChromePage>
          <IntegrationsSettings
            thread={thread}
            projectId={params.projectId}
            provider={params.provider as ProviderKind | undefined}
          />
        </ChromePage>
    </PageChrome>
  );
}
