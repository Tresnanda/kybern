import { router } from "expo-router";
import { View } from "react-native";
import { ApprovalPanel } from "../src/features/Approvals";
import { count } from "../src/state/format";
import { useApp } from "../src/state/runtime";
import { useLists } from "../src/state/useLists";
import { Empty, Group, Row, T } from "../src/ui/primitives";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
export default function Activity() {
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const running = app.threads.filter(
    (t) =>
      t.status === "running" ||
      t.status === "awaiting-approval" ||
      app.activity.some(
        (a) =>
          a.thread_id === t.id &&
          a.active_agents + a.active_processes + a.active_monitors > 0,
      ),
  );
  const idle = !app.approvals.length && !running.length;
  return (
    <PageChrome title="Activity" variant="large">
      {/* One empty state when nothing is happening: no intro, no empty section headers. */}
      <ChromePage contentStyle={idle ? { flexGrow: 1 } : undefined}>
        {idle ? (
          <Empty
            icon="checkmark.circle"
            title="Nothing needs you"
            detail="Approvals and running agents show up here."
          />
        ) : (
          <>
            <Group title="Needs your attention">
              {app.approvals.length ? (
                app.approvals.map((a) => (
                  <View key={a.id} style={{ gap: 10, marginBottom: 20 }}>
                    <Row
                      title={
                        app.threads.find((t) => t.id === a.thread_id)?.title ||
                        "Open thread"
                      }
                      icon="text.bubble"
                      onPress={() =>
                        router.push({
                          pathname: "/thread/[id]",
                          params: { id: a.thread_id },
                        })
                      }
                    />
                    <ApprovalPanel approval={a} />
                  </View>
                ))
              ) : (
                <T variant="footnote" tone="muted">No approvals waiting.</T>
              )}
            </Group>
            {running.length ? (
              <Group title="Working now">
                {running.map((t) => (
                  <Row
                    key={t.id}
                    title={t.title || "Untitled thread"}
                    detail={(() => {
                      const a = app.activity.find((a) => a.thread_id === t.id);
                      return [
                        lists.projects.find((p) => p.id === t.project_id)?.name,
                        a?.active_agents ? count(a.active_agents, "agent") : "",
                        a?.active_processes ? count(a.active_processes, "process", "processes") : "",
                        a?.active_monitors ? count(a.active_monitors, "monitor") : "",
                      ]
                        .filter(Boolean)
                        .join(" · ");
                    })()}
                    icon="circle.dotted"
                    onPress={() =>
                      router.push({ pathname: "/thread/[id]", params: { id: t.id } })
                    }
                  />
                ))}
              </Group>
            ) : null}
          </>
        )}
      </ChromePage>
    </PageChrome>
  );
}
