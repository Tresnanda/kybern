// Settings, as September laid it out. Phone: two raised cards of categories,
// "On this phone" and "On <computer>", each opening its own page. iPad: the
// same categories as a rail beside the selected page.
import Constants from "expo-constants";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { appVersion } from "../src/features/settings/AppUpdates";
import {
  SettingsBody,
  TITLES,
  openCategory,
  useCategories,
  type Category,
  type CategoryId,
} from "../src/features/settings/categories";
import { useLayout } from "../src/state/layout";
import { currentClient } from "../src/state/runtime";
import { choiceMenu, pickSettingsMachine, settingsClient, useSettingsChoice } from "../src/state/machineChoice";
import { InsetGroup, ListRow } from "../src/ui/List";
import { Group, Icon, Row, T, Tap } from "../src/ui/primitives";
import { ChromePage, PageChrome, useChromeScroll } from "../src/ui/glass/PageChrome";
import Animated from "react-native-reanimated";
import { space, useTheme } from "../src/ui/theme";

function versionLine() {
  const daemon = (settingsClient() ?? currentClient())?.info?.version;
  return [`Kybern for mobile ${appVersion() || Constants.nativeAppVersion || ""}`.trim(), daemon ? `Kybern ${daemon} on the computer` : null]
    .filter(Boolean)
    .join(" · ");
}

/** With more than one machine, the machine settings below belong to the one picked here. */
function MachineChoice() {
  const choice = useSettingsChoice();
  if (!choice) return null;
  return (
    <InsetGroup>
      <ListRow
        title="Machine"
        leading="laptopcomputer"
        value={choice.name}
        valueMenu={choiceMenu(choice, pickSettingsMachine)}
      />
    </InsetGroup>
  );
}

// The selectable category list shown in the wide master-detail rail.
function SettingsRail({
  label,
  items,
  selected,
  onSelect,
  children,
}: {
  label: string;
  items: Category[];
  selected: CategoryId;
  onSelect: (category: CategoryId) => void;
  children?: React.ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <View style={{ marginBottom: 18 }}>
      <T variant="sectionHeader" accessibilityRole="header" style={{ marginBottom: space.xs, paddingHorizontal: 12 }}>
        {label}
      </T>
      {children ? <View style={{ paddingHorizontal: 12 }}>{children}</View> : null}
      {items.map((item) => {
        const active = item.id === selected;
        return (
          <Tap
            key={item.id}
            label={item.title}
            selected={active}
            onPress={() => onSelect(item.id)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-start",
              gap: 12,
              paddingHorizontal: 12,
              paddingVertical: 11,
              borderRadius: 12,
              backgroundColor: active ? colors.raised : undefined,
            }}
          >
            <Icon name={item.icon} size={19} color={active ? colors.ink : colors.secondary} />
            <T variant="label" numberOfLines={1} style={{ flex: 1 }}>
              {item.title}
            </T>
          </Tap>
        );
      })}
    </View>
  );
}

/** iPad: the categories as a rail beside the selected page, both under the chrome. */
function SettingsSplit({ selected, onSelect }: { selected: CategoryId; onSelect: (category: CategoryId) => void }) {
  const { colors } = useTheme();
  const { phone, computer, computerName } = useCategories();
  const chrome = useChromeScroll();
  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      <View style={{ width: 300, borderRightWidth: 0.5, borderColor: colors.line }}>
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          scrollIndicatorInsets={{ top: chrome.top }}
          contentContainerStyle={{ padding: 14, paddingTop: chrome.contentTop }}
          showsVerticalScrollIndicator={false}
        >
          <SettingsRail label="On this phone" items={phone} selected={selected} onSelect={onSelect} />
          <SettingsRail label={`On ${computerName}`} items={computer} selected={selected} onSelect={(id) => (id === "schedules" ? openCategory(id) : onSelect(id))}>
            <MachineChoice />
          </SettingsRail>
        </ScrollView>
      </View>
      <Animated.ScrollView
        key={selected}
        {...chrome.scrollProps}
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ padding: 24, paddingTop: chrome.contentTop, width: "100%", maxWidth: 760, alignSelf: "center" }}
      >
        <T variant="title" accessibilityRole="header" style={{ marginBottom: 18 }}>
          {TITLES[selected]}
        </T>
        <SettingsBody category={selected} />
        <T variant="caption" tone="muted" style={{ marginTop: 24 }}>
          {versionLine()}
        </T>
      </Animated.ScrollView>
    </View>
  );
}

export default function SettingsScreen() {
  const { colors } = useTheme();
  const { regular } = useLayout();
  const { phone, computer, computerName } = useCategories();
  const [selected, setSelected] = useState<CategoryId>("appearance");
  const computerLabel = `On ${computerName}`;

  if (regular)
    return (
      <PageChrome title="Settings">
        <SettingsSplit selected={selected} onSelect={setSelected} />
      </PageChrome>
    );

  const card = { backgroundColor: colors.raised, borderRadius: 24, paddingHorizontal: 18 };
  const row = (item: Category) => (
    <Row
      key={item.id}
      title={item.title}
      detail={item.subtitle}
      detailLines={2}
      icon={item.icon}
      onPress={() => openCategory(item.id)}
    />
  );
  return (
    <PageChrome title="Settings" variant="large">
      <ChromePage>
        <Group title="On this phone">
          <View style={card}>{phone.map(row)}</View>
        </Group>
        <Group title={computerLabel}>
          <View style={card}>
            <MachineChoice />
            {computer.map(row)}
          </View>
        </Group>
        <T variant="caption" tone="muted">
          {versionLine()}
        </T>
      </ChromePage>
    </PageChrome>
  );
}
