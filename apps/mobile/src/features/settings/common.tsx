// Building blocks every Settings page shares, in the September look: a group
// (caption title, flat rows, an optional caption footer), a toggle row, and the
// "connect first" state. Pages render only their groups; the host (phone route
// or iPad detail) owns the scroll view and its 24 pt padding.
import { useSettingsLive } from "../../state/machineChoice";
import { router } from "expo-router";
import { Children, type PropsWithChildren, type ReactNode } from "react";
import { View } from "react-native";
import { useApp } from "../../state/runtime";
import { useSettings } from "../../state/settings";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../../ui/List";
import { ErrorBanner } from "../../ui/primitives";
import { Toggle } from "../../ui/Toggle";
import { useTheme } from "../../ui/theme";

/** A titled group of rows (September's Group): caption title, the rows, 26 pt below. */
export function Section({
  title,
  footer,
  action,
  children,
}: PropsWithChildren<{
  title?: string;
  footer?: string | null;
  /** Kept for callers: every group's title now sits flush, as September's did. */
  first?: boolean;
  action?: { title: string; onPress: () => void; label?: string };
}>) {
  const rows = Children.toArray(children).filter(Boolean);
  return (
    <View style={{ marginBottom: 26 }}>
      {title ? <SectionHeader title={title} first action={action} /> : null}
      {rows.length ? <InsetGroup>{rows}</InsetGroup> : null}
      {footer ? <SectionFooter>{footer}</SectionFooter> : null}
    </View>
  );
}

/** A setting that is on or off. */
export function ToggleRow({
  title,
  subtitle,
  value,
  onChange,
  disabled,
  leading,
}: {
  title: string;
  subtitle?: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  leading?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <ListRow
      title={title}
      subtitle={subtitle}
      subtitleLines={3}
      titleLines={2}
      leading={leading}
      label={`${title}, ${value ? "on" : "off"}`}
      trailing={
        <Toggle
          accessibilityLabel={title}
          value={value}
          disabled={disabled}
          onValueChange={onChange}
          trackColor={{ true: colors.accent }}
        />
      }
    />
  );
}

/**
 * Renders `children` once the computer's settings are here. While disconnected
 * it offers the way back instead; a failed save or read shows above.
 */
export function WithSettings({ children }: { children: ReactNode }) {
  const app = useApp();
  const { settings, error } = useSettings();
  // Another machine of the network answers for Settings while the computer the phone is at is away (#245).
  const live = useSettingsLive();
  // A reconnect in progress keeps the page quiet; only a lost connection offers the way back.
  if (!live && (app.status === "connecting" || app.status === "reconnecting")) return null;
  if (!live)
    return (
      <Section first footer="Reconnect to change these settings.">
        <ListRow
          title="Connect your computer"
          leading="laptopcomputer"
          chevron
          onPress={() => router.push("/connect")}
        />
      </Section>
    );
  return (
    <>
      <ErrorBanner error={error} />
      {settings ? children : null}
    </>
  );
}
