import { useLocalSearchParams } from "expo-router";
import { SettingsBody, TITLES, categoryOf } from "../src/features/settings/categories";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";

export default function SettingsDetail() {
  const category = categoryOf(useLocalSearchParams<{ category?: string }>().category);
  return (
    <PageChrome title={TITLES[category]}>
        <ChromePage>
          <SettingsBody category={category} />
        </ChromePage>
    </PageChrome>
  );
}
