import { AppUpdatesSettings } from "../src/features/settings/AppUpdates";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";

export default function AppUpdatesScreen() {
  return (
    <PageChrome title={"App updates"}>
        <ChromePage>
          <AppUpdatesSettings />
        </ChromePage>
    </PageChrome>
  );
}
