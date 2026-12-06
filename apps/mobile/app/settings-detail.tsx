import { Stack, useLocalSearchParams } from "expo-router";
import { SettingsBody, TITLES, categoryOf } from "../src/features/settings/categories";
import { Page } from "../src/ui/primitives";

export default function SettingsDetail() {
  const category = categoryOf(useLocalSearchParams<{ category?: string }>().category);
  return (
    <Page>
      <Stack.Screen options={{ title: TITLES[category] }} />
      <SettingsBody category={category} />
    </Page>
  );
}
