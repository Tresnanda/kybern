import { router } from "expo-router";
import { useCallback } from "react";
import { View } from "react-native";
import { sandboxLabel } from "../../../packages/kybern-client/src/sandboxes";
import { ApprovalPanel } from "../src/features/Approvals";
import { activityRows, workParts, type ActivityRow } from "../src/features/homeModel";
import { useSpaceLive } from "../src/features/useSpaceLive";
import { agentsModel } from "../src/state/agents";
import type { ListsView } from "../src/state/machineLists";
import { useApp, useThreadValue } from "../src/state/runtime";
import type { ThreadState } from "../src/state/transcript";
import { Empty, Group, Row } from "../src/ui/primitives";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";

/** The first live process's command ("pnpm dev"), else the first live agent's name; null before the thread loads. */
function liveWorkName(snapshot: ThreadState): string | null {
  const model = agentsModel([], snapshot.tasks);
  return model.processes.find((row) => row.active)?.title ?? model.agents.find((row) => row.active)?.title ?? null;
}

/**
 * One thread at work: its title, then what runs in it by name ("pnpm dev"),
 * the counts and where it lives, so "1 process" on Home reads as that process here.
 */
function WorkRow({ row, lists }: { row: ActivityRow; lists: ListsView }) {
  const { thread } = row;
  const name = useThreadValue(thread.id, liveWorkName);
  const parts = workParts(row);
  const project = lists.projectOf(thread)?.name;
  const machine = lists.machineOfThread(thread.id);
  // Where it runs, as on the thread's row: a sandbox before the computer that keeps it.
  const where = thread.sandbox ? sandboxLabel(thread.sandbox) : machine?.showGlyph ? machine.name : null;
  const detail = [name, ...(parts.length ? parts : ["Working"]), project, where]
    .filter(Boolean)
    .join(" · ");
  const open = useCallback(() => router.push({ pathname: "/thread/[id]", params: { id: thread.id } }), [thread.id]);
  return <Row title={thread.title || "Untitled thread"} detail={detail} detailLines={2} icon="circle.dotted" onPress={open} />;
}

/**
 * Approvals waiting on the computer the phone is at, and every thread at work
 * in the active space on every linked machine. The working list is
 * `activityRows` over `useSpaceLive`, the same selector Home's Activity tile
 * sums, so the tile's "1 process" is always a row here.
 */
export default function Activity() {
  const app = useApp();
  const { lists, live, isWorking } = useSpaceLive();
  const working = activityRows(live, lists.activity, isWorking);
  const idle = !app.approvals.length && !working.length;
  return (
    <PageChrome title="Activity" variant="large">
      {/* One empty state when nothing is happening: no intro, no empty section headers. */}
      <ChromePage contentStyle={idle ? { flexGrow: 1 } : undefined}>
        {idle ? (
          <Empty icon="checkmark.circle" title="Nothing running" detail="Approvals and agents at work show up here." />
        ) : (
          <>
            {app.approvals.length ? (
              <Group title="Needs your attention">
                {app.approvals.map((a) => (
                  <View key={a.id} style={{ gap: 10, marginBottom: 20 }}>
                    <Row
                      title={lists.threads.find((t) => t.id === a.thread_id)?.title || "Open thread"}
                      icon="text.bubble"
                      onPress={() => router.push({ pathname: "/thread/[id]", params: { id: a.thread_id } })}
                    />
                    <ApprovalPanel approval={a} />
                  </View>
                ))}
              </Group>
            ) : null}
            {working.length ? (
              <Group title="Working now">
                {working.map((row) => (
                  <WorkRow key={row.thread.id} row={row} lists={lists} />
                ))}
              </Group>
            ) : null}
          </>
        )}
      </ChromePage>
    </PageChrome>
  );
}
