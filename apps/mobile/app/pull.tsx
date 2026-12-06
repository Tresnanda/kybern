// One pull request, in the pull request sheet's language (`PrFacts.tsx`): the state chip and title, the
// facts block (Branch · Changes · Merge · Reviews · Comments · Checks), the Description fold, then the
// Conversation section on the plain page. Review opens a sheet;
// Check out and Send to agent pick a worktree conversation in a sheet; comments can be
// selected and sent to an agent that repairs the branch.
import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { Linking, RefreshControl, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { resolvePrStateKind, reviewDecisionWord } from "../../../packages/kybern-client/src/pullRequests";
import { PrDescription, PrFacts, PrHeading } from "../src/features/PrFacts";
import { PrSection } from "../src/features/PullRequests";
import { ProblemState } from "../src/ui/Problem";
import { count } from "../src/state/format";
import type { PrReviewEntry } from "../src/state/protocol";
import { usePrPage, usePullRequest } from "../src/state/pulls";
import { errorText } from "../src/state/runtime";
import { relativeTime } from "../src/state/threadList";
import { Alert, confirm } from "../src/ui/Alert";
import { ChromeBar } from "../src/ui/ChromeBar";
import type { MenuItem } from "../src/ui/menuModel";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
import { Check } from "../src/ui/CheckRow";
import { Markdown } from "../src/ui/Markdown";
import { Button, ErrorBanner, styles, T, Tap } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";
import { useLists } from "../src/state/useLists";


export default function PullRequestScreen() {
  const { projectId = "", number: raw = "0", repo } = useLocalSearchParams<{ projectId: string; number: string; repo?: string }>();
  const number = Number(raw);
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const project = lists.projects.find((p) => p.id === projectId);
  const pr = usePullRequest(projectId, number, repo);
  const detail = pr.detail;
  const head = detail?.head_sha;
  const comments = usePrPage(projectId, number, "comments", pr.revision, head, repo);
  const reviews = usePrPage(projectId, number, "reviews", pr.revision, head, repo);
  const inline = usePrPage(projectId, number, "review_comments", pr.revision, head, repo);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    setRefreshing(true);
    pr.reload();
  };

  const entries = useMemo(() => {
    const tagged = [
      ...(comments.data?.entries ?? []).map((entry) => ({ id: `comments:${entry.id}`, entry })),
      ...(reviews.data?.entries ?? []).filter((e) => e.body.trim()).map((entry) => ({ id: `reviews:${entry.id}`, entry })),
      ...(inline.data?.entries ?? []).map((entry) => ({ id: `review_comments:${entry.id}`, entry })),
    ];
    return tagged.sort((a, b) => a.entry.updated_at.localeCompare(b.entry.updated_at));
  }, [comments.data, reviews.data, inline.data]);
  const pageError = comments.error ?? reviews.error ?? inline.error;

  const p = detail?.pull_request;
  const kind = p ? resolvePrStateKind(p, detail?.merge_state_status) : "open";
  const open = p?.state.toUpperCase() === "OPEN";
  const selected = pr.draft.selected.length;

  function copyLink() {
    if (!p) return;
    void Clipboard.setStringAsync(p.url);
    showToast("Link copied");
  }
  function close() {
    confirm({
      title: `Close pull request #${number}?`,
      message: "It stays on GitHub and can be reopened there.",
      confirm: "Close",
      onConfirm: () =>
        void pr.act("close").then(
          () => showToast("Pull request closed"),
          (e) =>
            Alert.alert("The pull request is still open", errorText(e, "close the pull request"), [{ text: "OK" }]),
        ),
    });
  }
  const openSheet = (mode: "review" | "checkout" | "repair") =>
    router.push({
      pathname: mode === "review" ? "/pull-review" : "/pull-send",
      params: { projectId, number: String(number), ...(repo ? { repo } : {}), ...(mode === "review" ? {} : { mode }) },
    });
  // Send to agent and Check out work in the project's own repository, not a group member's.
  const local = open && !repo;
  const menu: MenuItem[] = [
    ...(local
      ? [
          { title: "Send to agent…", icon: "paperplane" as const, onPress: () => openSheet("repair") },
          { title: "Check out…", icon: "arrow.triangle.branch" as const, onPress: () => openSheet("checkout") },
        ]
      : []),
    ...(p
      ? [
          { title: "Open on GitHub", icon: "arrow.up.right" as const, onPress: () => void Linking.openURL(p.url) },
          { title: "Copy link", icon: "link" as const, onPress: copyLink },
        ]
      : []),
    ...(open ? [{ title: "Close pull request…", icon: "xmark.circle" as const, destructive: true, onPress: close }] : []),
  ];

  return (
    <PageChrome
      title={`PR #${number}`}
      actions={[
        open && { text: "Review", label: "Review this pull request", disabled: !detail, onPress: () => openSheet("review") },
        { menu, title: p ? `#${number} ${p.title}` : `#${number}`, label: "Pull request actions" },
      ]}
    >
      <ChromePage
        contentStyle={{ paddingBottom: insets.bottom + (selected ? 120 : 40) }}
        pull={{ refreshing: refreshing && pr.loading, onRefresh: refresh, label: "Refreshing pull request" }}
        refreshControl={<RefreshControl refreshing={refreshing && pr.loading} onRefresh={refresh} tintColor={colors.ink} />}
      >
        {!detail ? (
          pr.error ? (
            <ProblemState problem={pr.error} onRetry={pr.reload} />
          ) : (
            <Working label="Loading pull request" />
          )
        ) : (
          <>
            <ErrorBanner error={pr.error} onRetry={pr.reload} />
            <PrHeading kind={kind} number={number} repo={repo ?? project?.name ?? ""} detail={detail} />
            <View style={{ marginTop: 24 }}>
              <PrFacts
                detail={detail}
                files={local || (!repo && project) ? { target: { projectId, projectName: project?.name ?? "" }, number } : null}
                onCopyBranch={(name) => {
                  void Clipboard.setStringAsync(name);
                  showToast("Branch name copied");
                }}
              />
            </View>
            <View style={{ marginTop: 24 }}>
              <PrDescription body={detail.body} />
            </View>

            <PrSection
              title="Conversation"
              aside={entries.length ? String(entries.length) : undefined}
              action={
                selected
                  ? { title: "Clear", label: "Clear selected comments", onPress: () => pr.update({ selected: [], findings: {} }) }
                  : undefined
              }
            >
              {pageError ? (
                <ErrorBanner error={pageError} onRetry={pr.reload} />
              ) : !comments.data && !reviews.data ? (
                <Working label="Loading conversation" />
              ) : entries.length ? (
                <View>
                  {entries.map(({ id, entry }, i) => (
                    <Comment
                      key={id}
                      entry={entry}
                      first={i === 0}
                      selected={pr.draft.selected.includes(id)}
                      selectable={local}
                      onToggle={() => {
                        try {
                          pr.toggleFinding(id, entry);
                        } catch {
                          showToast("Select at most 100 comments for one repair");
                        }
                      }}
                    />
                  ))}
                  {local && (
                    <T variant="caption" tone="muted" style={{ paddingTop: 12 }}>
                      Select comments to send them to an agent that repairs this branch.
                    </T>
                  )}
                </View>
              ) : (
                <T variant="caption" tone="muted">
                  No comments yet.
                </T>
              )}
            </PrSection>
          </>
        )}
      </ChromePage>
      {selected > 0 && open && (
        <ChromeBar edge="bottom" style={{ paddingHorizontal: 24, paddingTop: 12 }}>
          <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", paddingBottom: 16 }}>
            <Button icon="paperplane" onPress={() => openSheet("repair")}>
              {`Send ${count(selected, "comment")} to agent`}
            </Button>
          </View>
        </ChromeBar>
      )}
    </PageChrome>
  );
}

function Comment({
  entry,
  first,
  selected,
  selectable,
  onToggle,
}: {
  entry: PrReviewEntry;
  first: boolean;
  selected: boolean;
  selectable: boolean;
  onToggle: () => void;
}) {
  const where = entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ""}` : "";
  const review = reviewDecisionWord(entry.state);
  return (
    <View style={{ paddingTop: first ? 4 : 18, paddingBottom: 4, gap: 6 }}>
      <View style={[styles.line, { gap: 8, minHeight: 0, alignItems: "flex-start" }]}>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
            <T variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
              {entry.author}
            </T>
            <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {relativeTime(entry.updated_at)}
            </T>
            {entry.state === "APPROVED" || entry.state === "CHANGES_REQUESTED" ? (
              <T variant="caption" tone={entry.state === "APPROVED" ? "positive" : "warning"}>
                {review}
              </T>
            ) : null}
          </View>
          {where ? (
            <T variant="code" tone="secondary" numberOfLines={1} ellipsizeMode="middle">
              {where}
            </T>
          ) : null}
        </View>
        {selectable && (
          <Tap
            label={selected ? "Deselect comment" : "Select comment for the agent"}
            selected={selected}
            static
            onPress={onToggle}
            hitSlop={8}
            style={{ width: 44, minHeight: 32, alignItems: "flex-end" }}
          >
            <Check checked={selected} size={20} />
          </Tap>
        )}
      </View>
      <Markdown text={entry.body} />
    </View>
  );
}
