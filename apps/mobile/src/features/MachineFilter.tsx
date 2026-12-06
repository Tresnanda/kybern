// The "All machines" filter (design §5.3). Every machine is connected at once, so
// there is nothing to switch: the filter only narrows the lists. It exists once
// there are two or more machines; with one, Home's title is the plain wordmark.
import { router } from "expo-router";
import { View } from "react-native";
import { setMachineFilter, useMachineFilter } from "../state/machineFilter";
import { connect, machineHub, useApp, useMachineView } from "../state/runtime";
import { sameNameAddresses } from "../machines/labels";
import { MenuButton } from "../ui/ActionMenu";
import { Brand } from "../ui/Brand";
import type { MenuItem } from "../ui/menuModel";
import { Icon, styles, T } from "../ui/primitives";
import { radius, useTheme } from "../ui/theme";

/** "All machines ✓ / MacBook / satyamas · Offline / Machines…" as menu sections; empty with one machine. */
export function useMachineMenuItems(): MenuItem[] {
  const app = useApp();
  const view = useMachineView();
  const chosen = useMachineFilter();
  if (view.machines.length < 2) return [];
  const offline = app.status === "failed" || app.status === "closed" || app.status === "idle";
  const connections = machineHub().connections();
  const addresses = sameNameAddresses(connections.map((c) => ({ id: c.record.machineId, name: c.record.name, routes: c.record.routes })));
  const withAddress = (id: string, line: string) => (addresses.has(id) ? `${addresses.get(id)} · ${line}` : line);
  // The way off a computer that stopped answering: another saved computer that is up.
  const switchTo = offline
    ? connections.filter(
        (c) =>
          c.record.machineId !== app.activeId &&
          (c.status === "online" || c.status === "relaying" || c.status === "needs-update") &&
          app.environments.some((e) => e.id === c.record.machineId),
      )
    : [];
  return [
    {
      title: "Show threads from",
      inline: true,
      children: [
        { title: "All machines", checked: chosen === null, onPress: () => setMachineFilter(null) },
        ...view.machines.map<MenuItem>((machine) => ({
          title: machine.name,
          subtitle: withAddress(
            machine.machineId,
            machine.status === "online" || machine.status === "needs-update"
              ? machine.isLocal ? "Online · Paired with this phone" : "Online"
              : machine.status === "relaying" ? "Relaying" : machine.status === "paused" ? "Paused" : "Offline",
          ),
          checked: chosen === machine.machineId,
          onPress: () => setMachineFilter(machine.machineId),
        })),
      ],
    },
    {
      title: "Machine actions",
      inline: true,
      children: [
        ...(offline && app.activeId ? [{ title: "Reconnect", icon: "arrow.clockwise" as const, onPress: () => connect(app.activeId) }] : []),
        ...switchTo.map((c) => ({
          title: `Connect through ${c.record.name}`,
          ...(addresses.has(c.record.machineId) ? { subtitle: addresses.get(c.record.machineId) } : {}),
          icon: "arrow.triangle.swap" as const,
          onPress: () => connect(c.record.machineId),
        })),
        { title: "Add a machine…", icon: "plus", onPress: () => router.push("/machines") },
        { title: "Manage machines…", icon: "laptopcomputer", onPress: () => router.push("/machines") },
      ],
    },
  ];
}

/**
 * Home's title, as in September: the mark and the wordmark. With two or more machines it is also the machine filter:
 * a chosen machine's name takes the wordmark's place, and a small chevron says it opens a menu.
 */
export function MachineTitle() {
  const { colors } = useTheme();
  const view = useMachineView();
  const chosen = useMachineFilter();
  const items = useMachineMenuItems();
  const picked = chosen ? view.machines.find((m) => m.machineId === chosen) : undefined;
  const content = (
    <View style={[styles.line, { gap: 9, minHeight: 44 }]}>
      <Brand size={21} />
      <T variant="heading" numberOfLines={1} style={{ fontSize: 19, flexShrink: 1 }}>
        {picked ? picked.name : "kybern"}
      </T>
      {items.length ? <Icon name="chevron.down" size={10} color={colors.muted} /> : null}
    </View>
  );
  if (!items.length) return content;
  return (
    <MenuButton items={items} label={`${picked ? picked.name : "All machines"}. Filter threads by machine`} radius={radius.sm} style={{ flexShrink: 1 }}>
      {content}
    </MenuButton>
  );
}
