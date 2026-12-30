import { router } from "expo-router";
import { useContext, useState, type ReactNode } from "react";
import { View } from "react-native";
import {
  delegationState,
  filesLabel,
  messageSenderName,
  purposeLabel,
  resultNeedsClamp,
  resultPreview,
  shortBranch,
  workspaceLabel,
} from "../../../../packages/kybern-client/src/delegations";
import { sandboxServiceName } from "../../../../packages/kybern-client/src/sandboxes";
import type { AgentResultItem, ThreadMessagePart } from "../state/protocol";
import { count } from "../state/format";
import { Icon, T, Tap, styles } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { ServiceTile } from "../ui/ServiceTile";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { useTheme } from "../ui/theme";
import { LaunchChildren } from "./WorkRow";

/** The September conversation card: a rounded surface, no border. */
function Card({ children, padded = true }: { children: ReactNode; padded?: boolean }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        borderRadius: 14,
        backgroundColor: colors.surface,
        paddingHorizontal: 12,
        paddingVertical: padded ? 10 : 6,
        gap: 6,
      }}
    >
      {children}
    </View>
  );
}

/** A message from another thread (or Kybern): sender and purpose, then the body. */
export function ThreadMessageCard({ part }: { part: ThreadMessagePart }) {
  const { colors } = useTheme();
  const [expanded, setExpanded] = useState(false);
  const long = resultNeedsClamp(part.body);
  const sender = messageSenderName(part);
  return (
    <Card>
      <View style={[styles.line, { gap: 8 }]}>
        <Icon name="text.bubble" size={14} color={colors.secondary} />
        <T variant="caption" tone="secondary" numberOfLines={1} style={{ flex: 1 }}>
          {`${purposeLabel(part.purpose)} from ${sender}`}
        </T>
        {!!part.from_thread_id && (
          <Tap
            label={`Open ${sender}`}
            onPress={() => router.push({ pathname: "/thread/[id]", params: { id: part.from_thread_id! } })}
            hitSlop={12}
            style={{ alignItems: "center", justifyContent: "center" }}
          >
            <T variant="caption" tone="accent">
              Open
            </T>
          </Tap>
        )}
      </View>
      <T selectable numberOfLines={long && !expanded ? 8 : undefined}>
        {part.body}
      </T>
      {long && (
        <Tap
          label={expanded ? "Show less" : "Show the full message"}
          onPress={() => setExpanded((value) => !value)}
          style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}
        >
          <T variant="caption" tone="accent">
            {expanded ? "Show less" : "Show more"}
          </T>
        </Tap>
      )}
    </Card>
  );
}

function ResultRow({ item, first }: { item: AgentResultItem; first: boolean }) {
  const { colors } = useTheme();
  const state = delegationState(item.status);
  const sandbox = useContext(LaunchChildren).find((child) => child.id === item.thread_id)?.sandbox;
  const files = item.files_touched?.length ?? item.diffstat?.files ?? 0;
  // Beside the service's tile its name says the rest ("a sandbox at instabox"); without the thread, the words alone.
  const where =
    item.workspace === "sandbox"
      ? sandbox ? sandboxServiceName(sandbox.service) : workspaceLabel(item)
      : item.workspace === "worktree" && item.branch
        ? shortBranch(item.branch)
        : files > 0
          ? `${filesLabel(files)} touched`
          : "";
  const preview = resultPreview(item) || (item.status === "running" ? "Still working" : "No result text");
  return (
    <Tap
      label={["Open " + item.title, state.word, sandbox ? workspaceLabel(item, sandbox) : ""].filter(Boolean).join(", ")}
      onPress={() => router.push({ pathname: "/thread/[id]", params: { id: item.thread_id } })}
      style={[styles.line, { alignItems: "flex-start", minHeight: 48, gap: 10, paddingVertical: 8 }]}
    >
      <View style={{ paddingTop: 2 }}>
        <ProviderMark kind={item.provider} size={15} />
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="label" numberOfLines={1}>
          {item.title}
        </T>
        <View style={[styles.line, { gap: 6 }]}>
          <StatusGlyph phase={state.phase} size={12} />
          <T variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
            {[state.word, where && !sandbox ? where : ""].filter(Boolean).join(" · ")}
          </T>
          {sandbox && (
            <>
              <ServiceTile service={sandbox.service} size={13} />
              <T variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                {where}
              </T>
            </>
          )}
        </View>
        <T variant="caption" tone="secondary" numberOfLines={2}>
          {preview}
        </T>
      </View>
      <View style={{ paddingTop: 4 }}>
        <Icon name="chevron.right" size={11} color={colors.muted} />
      </View>
    </Tap>
  );
}

/** What the delegated agents reported back, one row each. */
export function AgentResultsList({ items }: { items: AgentResultItem[] }) {
  const { colors } = useTheme();
  return (
    <Card padded={false}>
      <View style={[styles.line, { gap: 8, paddingTop: 6 }]}>
        <Icon name="person.2" size={14} color={colors.secondary} />
        <T variant="caption" tone="secondary">
          {items.length === 1 ? "Agent result" : count(items.length, "agent result")}
        </T>
      </View>
      <View>
        {items.map((item, index) => (
          <ResultRow key={item.task_id} item={item} first={index === 0} />
        ))}
      </View>
    </Card>
  );
}
