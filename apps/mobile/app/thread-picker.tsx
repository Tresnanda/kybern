import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { threadReferencePart } from "../../../packages/kybern-client/src/threadReferences";
import { addContext } from "../src/state/draft";
import type { Thread, ThreadSearchHit } from "../src/state/protocol";
import {
  isFreeChatProject,
  providerDisplayName,
} from "../src/state/protocol";
import { errorText, rpc, useApp } from "../src/state/runtime";
import {
  Empty,
  ErrorBanner,
  Group,
  Icon,
  Page,
  Row,
  T,
  Tap,
  styles,
} from "../src/ui/primitives";
import { radius, useTheme } from "../src/ui/theme";
import { SheetSearch } from "../src/ui/Search";
import { Working } from "../src/ui/Working";
import { useLists } from "../src/state/useLists";

export default function ThreadPicker() {
  const { threadId, projectId } = useLocalSearchParams<{
    threadId?: string;
    projectId?: string;
  }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const current = app.threads.find((thread) => thread.id === threadId);
  const initialProjectId = projectId ?? current?.project_id ?? "";
  const [scopeProjectId, setScopeProjectId] = useState(initialProjectId);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ThreadSearchHit[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const searchGeneration = useRef(0);

  useEffect(() => {
    let alive = true;
    const generation = ++searchGeneration.current;
    setLoadingMore(false);
    const timer = setTimeout(() => {
      setLoading(true);
      setError("");
      void rpc("threads.search", {
        ...(scopeProjectId ? { project_id: scopeProjectId } : {}),
        ...(!scopeProjectId ? { all_projects: true } : {}),
        ...(query.trim() ? { query: query.trim() } : {}),
        include_archived: true,
        limit: 100,
      })
        .then((result) => {
          if (alive && generation === searchGeneration.current)
            setHits(
              result.threads
                .filter((item) => item.thread.id !== threadId),
            );
          if (alive && generation === searchGeneration.current)
            setNextCursor(result.next_cursor ?? null);
        })
        .catch((cause) => {
          if (alive && generation === searchGeneration.current)
            setError(errorText(cause, "search your threads"));
        })
        .finally(() => {
          if (alive && generation === searchGeneration.current)
            setLoading(false);
        });
    }, query ? 180 : 0);
    return () => {
      alive = false;
      if (searchGeneration.current === generation) searchGeneration.current++;
      clearTimeout(timer);
    };
  }, [query, scopeProjectId, threadId, app.activeId]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    const generation = searchGeneration.current;
    setLoadingMore(true);
    setError("");
    try {
      const result = await rpc("threads.search", {
        ...(scopeProjectId ? { project_id: scopeProjectId } : {}),
        ...(!scopeProjectId ? { all_projects: true } : {}),
        ...(query.trim() ? { query: query.trim() } : {}),
        include_archived: true,
        cursor: nextCursor,
        limit: 100,
      });
      if (generation !== searchGeneration.current) return;
      setHits((current) => [
        ...current,
        ...result.threads.filter(
          (item) =>
            item.thread.id !== threadId &&
            !current.some(
              (existing) => existing.thread.id === item.thread.id,
            ),
        ),
      ]);
      setNextCursor(result.next_cursor ?? null);
    } catch (cause) {
      if (generation === searchGeneration.current) setError(errorText(cause, "search your threads"));
    } finally {
      if (generation === searchGeneration.current) setLoadingMore(false);
    }
  }

  const scopeName = scopeProjectId
    ? isFreeChatProject(scopeProjectId)
      ? "Free chat"
      : lists.projects.find((project) => project.id === scopeProjectId)?.name ??
        "This project"
    : "All projects";
  const grouped = useMemo(() => {
    const groups = new Map<string, ThreadSearchHit[]>();
    for (const hit of hits) {
      const list = groups.get(hit.thread.project_id);
      if (list) list.push(hit);
      else groups.set(hit.thread.project_id, [hit]);
    }
    return [...groups.entries()];
  }, [hits]);

  function choose(thread: Thread) {
    addContext(threadId ?? "new", threadReferencePart(thread));
    if (threadId)
      router.dismissTo({ pathname: "/thread/[id]", params: { id: threadId } });
    else router.dismissTo("/");
  }

  return (
    <Page>
      <View style={{ gap: 8, marginBottom: 16 }}>
        <SheetSearch
          placeholder="Search titles and messages"
          value={query}
          onChangeText={setQuery}
        />
        <View style={[styles.line, { gap: 8, flexWrap: "wrap" }]}>
          <T variant="caption" tone="secondary">
            Search in
          </T>
          <Tap
            label={`Search in ${scopeName}. Switch`}
            onPress={() =>
              setScopeProjectId(scopeProjectId ? "" : initialProjectId)
            }
            hitSlop={{ top: 6, bottom: 6 }}
            style={[
              styles.line,
              {
                minHeight: 32,
                height: 32,
                paddingHorizontal: 11,
                borderRadius: radius.full,
                backgroundColor: colors.raised,
                gap: 6,
              },
            ]}
          >
            <Icon name={scopeProjectId ? "folder" : "person.2"} size={14} />
            <T variant="caption">{scopeName}</T>
            <Icon
              name="arrow.triangle.swap"
              size={11}
              color={colors.secondary}
            />
          </Tap>
        </View>
        <T variant="caption" tone="muted">
          The reference adds the conversation’s stable ID to your message. It
          does not start or wake that conversation.
        </T>
      </View>
      <ErrorBanner error={error} />
      {loading ? (
        <Working label="Finding conversations" />
      ) : grouped.length ? (
        grouped.map(([groupProjectId, items]) => (
          <Group
            key={groupProjectId}
            title={
              isFreeChatProject(groupProjectId)
                ? "Free chat"
                : lists.projects.find((project) => project.id === groupProjectId)
                    ?.name ?? "Project"
            }
          >
            {items.map(({ thread, snippet, matched_at: matchedAt }) => (
              <Row
                key={thread.id}
                compact
                title={thread.title || "Untitled conversation"}
                detail={[
                  providerDisplayName(thread.provider.kind) ?? thread.provider.kind,
                  thread.status === "archived" ? "Archived" : "",
                  new Date(matchedAt ?? thread.updated_at).toLocaleString(),
                  snippet?.replace(/\s+/g, " ").trim(),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                detailLines={2}
                icon="text.bubble"
                onPress={() => choose(thread)}
              />
            ))}
          </Group>
        ))
      ) : (
        <Empty
          icon={query.trim() ? "magnifyingglass" : "text.bubble"}
          title={
            query.trim() ? `No results for “${query.trim()}”` : "No other conversations"
          }
          detail={
            scopeProjectId
              ? "Search all projects or start another conversation first."
              : "Try another title or message phrase."
          }
        />
      )}
      {nextCursor && !loading && (
        <View style={{ marginTop: 8 }}>
          <Tap
            label="Load older conversations"
            disabled={loadingMore}
            onPress={() => void loadMore()}
            style={{ minHeight: 44, alignItems: "center" }}
          >
            <T variant="label" tone="accent">
              {loadingMore ? "Loading…" : "Load older conversations"}
            </T>
          </Tap>
        </View>
      )}
    </Page>
  );
}
