import { router } from "expo-router";
import { useMemo, useState } from "react";
import { View } from "react-native";
import { SCHEDULE_EXAMPLES, encodeDraftParam, exampleTiming } from "../../../packages/kybern-client/src/scheduleDraft.ts";
import { timingShort } from "../../../packages/kybern-client/src/scheduleFormat.ts";
import { listedProject, listKey } from "../../../packages/kybern-client/src/scheduleHomes.ts";
import { MachineGlyph } from "../src/features/MachineGlyph";
import { scheduleMenuItems } from "../src/features/scheduleActions";
import { ValueCapsule } from "../src/features/Spaces";
import { isFreeChatProject } from "../src/state/protocol";
import { useMachineView } from "../src/state/runtime";
import { refreshSchedules, useSchedulesFeed, useSchedulesState } from "../src/state/schedules";
import { groupSchedules, projectCopiesOf, scheduleRow } from "../src/state/schedulesModel";
import { MenuButton } from "../src/ui/ActionMenu";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
import { InsetGroup, ListRow, SectionHeader } from "../src/ui/List";
import type { MenuItem } from "../src/ui/menuModel";
import { Empty, Group } from "../src/ui/primitives";
import { ProjectDot } from "../src/ui/TaskGlyphs";
import { radius, space } from "../src/ui/theme";

const LIVE = new Set(["online", "relaying", "needs-update"]);

/** Settings → Schedules: every machine's schedules together, grouped by the machine that keeps them. */
export default function SchedulesScreen() {
  useSchedulesFeed();
  const view = useMachineView();
  const schedules = useSchedulesState((s) => s.schedules);
  const loaded = useSchedulesState((s) => s.loaded);
  const failed = useSchedulesState((s) => s.failed);
  const [project, setProject] = useState<string | null>(null);
  const copies = useMemo(() => projectCopiesOf(view.projects), [view.projects]);
  const machines = useMemo(() => view.machines.map((m) => ({ machineId: m.machineId, name: m.name, live: LIVE.has(m.status) })), [view.machines]);
  const all = Object.values(schedules);

  // The projects that have a schedule, as the phone lists them: the filter offers only those.
  const used = useMemo(() => {
    const ids = new Set(all.map((s) => listedProject(s.project_id, s.holder, copies)));
    return view.projects.filter((p) => ids.has(p.primary.project.id) && !isFreeChatProject(p.primary.project.id));
  }, [all, copies, view.projects]);
  const chosen = project && used.some((p) => p.primary.project.id === project) ? project : null;
  const groups = useMemo(() => groupSchedules(schedules, machines, { project: chosen, projects: copies }), [schedules, machines, chosen, copies]);
  const projectName = (holder: string, id: string) => view.projects.find((p) => p.instances.some((i) => i.machineId === holder && i.project.id === id))?.name;
  const several = machines.length > 1;

  const create = (draft?: Parameters<typeof encodeDraftParam>[0]) =>
    router.push({ pathname: "/schedule", params: draft ? { draft: encodeDraftParam(draft) } : {} });
  const filterItems: MenuItem[] = [
    { title: "All projects", icon: "square.grid.2x2", checked: !chosen, onPress: () => setProject(null) },
    ...used.map<MenuItem>((p) => ({ title: p.name, icon: "folder", checked: chosen === p.primary.project.id, onPress: () => setProject(p.primary.project.id) })),
  ];
  const filterName = used.find((p) => p.primary.project.id === chosen)?.name ?? "All projects";

  const nothing = loaded && !all.length;
  return (
    <PageChrome title="Schedules" actions={[{ icon: "plus", label: "New schedule", onPress: () => create() }]}>
      <ChromePage pull={{ refreshing: false, onRefresh: () => void refreshSchedules(), label: "Refreshing schedules" }}>
        {failed ? (
          <Empty
            icon="wifi.slash"
            title="Connect to a computer to see schedules"
            detail="Schedules live on your computers, so the phone needs one to be online."
            action={{ title: "Try again", onPress: () => void refreshSchedules() }}
          />
        ) : nothing ? (
          <>
            <Empty
              icon="calendar.badge.clock"
              title="No schedules yet"
              detail="An agent runs your prompt at the times you pick."
              action={{ title: "New schedule", icon: "plus", onPress: () => create() }}
            />
            <Group title="Start from an example">
              <InsetGroup>
                {SCHEDULE_EXAMPLES.map((example) => (
                  <ListRow
                    key={example.name}
                    title={example.name}
                    subtitle={timingShort(exampleTiming(example.timing))}
                    chevron
                    onPress={() => create({ name: example.name, prompt: example.prompt, timing: exampleTiming(example.timing) })}
                  />
                ))}
              </InsetGroup>
            </Group>
          </>
        ) : (
          <>
            {used.length > 1 ? (
              <View style={{ flexDirection: "row", paddingBottom: space.xs }}>
                <MenuButton items={filterItems} title="Show" label={`Showing ${filterName}. Change project`} radius={radius.full} style={{ flexShrink: 1 }}>
                  <ValueCapsule compact label={filterName} leading={chosen ? <View style={{ width: 16, alignItems: "center" }}><ProjectDot projectId={chosen} /></View> : undefined} />
                </MenuButton>
              </View>
            ) : null}
            {groups.map((group, index) => {
              const glyph = view.machines.find((m) => m.machineId === group.machineId)?.glyph;
              return (
                <View key={group.machineId}>
                  {several ? (
                    <SectionHeader
                      first={index === 0 && used.length <= 1}
                      title={group.name}
                      leading={group.offline ? undefined : glyph ? <MachineGlyph glyph={glyph} size={18} /> : undefined}
                    />
                  ) : null}
                  <InsetGroup>
                    {group.schedules.map((schedule) => {
                      const row = scheduleRow(schedule, {
                        machineName: group.name,
                        projectName: projectName(schedule.holder, schedule.project_id),
                        machineNameOf: (id) => machines.find((m) => m.machineId === id)?.name,
                      });
                      const items = scheduleMenuItems(schedule);
                      return (
                        <ListRow
                          key={listKey(schedule.holder, schedule.id)}
                          title={row.title}
                          subtitle={row.subtitle}
                          subtitleLines={3}
                          warning={row.failure}
                          leading={schedule.unavailable ? "wifi.slash" : schedule.enabled ? "clock" : "pause.circle"}
                          dimmed={row.unavailable}
                          onPress={() => router.push({ pathname: "/schedule", params: { key: listKey(schedule.holder, schedule.id) } })}
                          menu={items.length ? items : undefined}
                          menuTitle={row.title}
                          trailing={items.length ? <MenuButton items={items} title={row.title} label={`${row.title}. Actions`} /> : undefined}
                        />
                      );
                    })}
                  </InsetGroup>
                </View>
              );
            })}
            {!groups.length && chosen ? <Empty variant="inline" title={`No schedules in ${filterName}.`} action={{ title: "Show all", onPress: () => setProject(null) }} /> : null}
          </>
        )}
      </ChromePage>
    </PageChrome>
  );
}
