// One pull request, laid out like the September task page: state, title and branches, then
// Checks, Description and Conversation sections on the plain page. Review opens a sheet;
// Check out and Send to agent pick a worktree conversation in a sheet; comments can be
// selected and sent to an agent that repairs the branch.
import * as Clipboard from "expo-clipboard";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { Linking, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  PR_STATE_WORDS,
  checkBucket,
  checksOutcome,
  checksPhrase,
  resolvePrStateKind,
  reviewDecisionWord,
  sortChecks,
  summarizeChecks,
} from "../../../packages/kybern-client/src/pullRequests";
import { CHECK_PHASE, PrSection, PrStateGlyph, prStateColor } from "../src/features/PullRequests";
import { ProblemState } from "../src/ui/Problem";
import { count } from "../src/state/format";
import type { PrReviewEntry } from "../src/state/protocol";
import { usePrPage, usePullRequest } from "../src/state/pulls";
import { errorText } from "../src/state/runtime";
import { relativeTime } from "../src/state/threadList";
import { Alert, confirm } from "../src/ui/Alert";
import { Check } from "../src/ui/CheckRow";
import { Markdown } from "../src/ui/Markdown";
import { Button, ErrorBanner, Icon, IconButton, styles, T, Tap } from "../src/ui/primitives";
import { StatusGlyph } from "../src/ui/TaskGlyphs";
import { showToast } from "../src/ui/Toast";
import { useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";
import { useLists } from "../src/state/useLists";

const CHECKS_SHOWN = 5;
const BUCKET_WORD = { passed: "Passed", failed: "Failing", pending: "Running", skipped: "Skipped" } as const;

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
  const [allChecks, setAllChecks] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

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
  const checks = useMemo(() => sortChecks(detail?.checks ?? []), [detail?.checks]);
  const summary = summarizeChecks(checks);
  const outcome = checksOutcome(summary);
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
  const menu = () =>
    Alert.alert(p ? `#${number} ${p.title}` : `#${number}`, undefined, [
      ...(local
        ? [
            { text: "Send to agent…", onPress: () => openSheet("repair") },
            { text: "Check out…", onPress: () => openSheet("checkout") },
          ]
        : []),
      ...(p
        ? [
            { text: "Open on GitHub", onPress: () => void Linking.openURL(p.url) },
            { text: "Copy link", onPress: copyLink },
          ]
        : []),
      ...(open ? [{ text: "Close pull request…", style: "destructive" as const, onPress: close }] : []),
      { text: "Cancel", style: "cancel" as const },
    ]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen
        options={{
          title: `#${number}`,
          headerRight: () => (
            <View style={styles.line}>
              {open && (
                <Tap
                  label="Review this pull request"
                  disabled={!detail}
                  onPress={() => openSheet("review")}
                  hitSlop={8}
                  style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}
                >
                  <T variant="label" tone={detail ? "ink" : "muted"}>
                    Review
                  </T>
                </Tap>
              )}
              <IconButton name="ellipsis" label="Pull request actions" onPress={menu} />
            </View>
          ),
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 24,
          paddingTop: 8,
          paddingBottom: insets.bottom + (selected ? 120 : 40),
          width: "100%",
          maxWidth: 760,
          alignSelf: "center",
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing && pr.loading}
            onRefresh={() => {
              setRefreshing(true);
              pr.reload();
            }}
            tintColor={colors.ink}
          />
        }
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
            <View style={{ gap: 8 }}>
              <View style={[styles.line, { gap: 8, minHeight: 0 }]}>
                <PrStateGlyph kind={kind} size={16} />
                <T variant="label" style={{ color: prStateColor(kind, colors) }}>
                  {PR_STATE_WORDS[kind]}
                </T>
                {!!reviewDecisionWord(p!.review_decision) && open && (
                  <T variant="caption" tone="secondary">
                    {reviewDecisionWord(p!.review_decision)}
                  </T>
                )}
              </View>
              <T variant="title" selectable>
                {p!.title}
              </T>
              <T variant="caption" tone="secondary">
                {`${p!.author} wants to merge `}
                <T variant="code" tone="ink">
                  {p!.head}
                </T>
                {" into "}
                <T variant="code" tone="ink">
                  {p!.base}
                </T>
              </T>
              <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                {[
                  project?.name,
                  `Updated ${relativeTime(p!.updated_at) === "Now" ? "just now" : `${relativeTime(p!.updated_at)} ago`}`,
                  count(detail.changed_files, "file"),
                  p!.additions != null ? `+${p!.additions} −${p!.deletions ?? 0}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </T>
            </View>

            <PrSection title="Checks" aside={checks.length ? String(checks.length) : undefined}>
              <View style={[styles.line, { gap: 12, minHeight: 44 }]}>
                {outcome ? (
                  <StatusGlyph phase={CHECK_PHASE[outcome]} size={16} animated={outcome === "pending"} />
                ) : (
                  <Icon name="checkmark.seal" size={16} color={colors.secondary} />
                )}
                <T variant="label" style={{ flex: 1, fontWeight: "400" }}>
                  {checksPhrase(summary)}
                </T>
              </View>
              {(allChecks ? checks : checks.slice(0, CHECKS_SHOWN)).map((check, i) => {
                const bucket = checkBucket(check);
                const row = (
                  <>
                    <StatusGlyph phase={CHECK_PHASE[bucket]} size={14} animated={bucket === "pending"} />
                    <View style={{ flex: 1 }}>
                      <T variant="label" style={{ fontWeight: "400" }} numberOfLines={1}>
                        {check.name}
                      </T>
                      <T variant="caption" tone="secondary">
                        {BUCKET_WORD[bucket]}
                      </T>
                    </View>
                    {check.url ? <Icon name="arrow.up.right" size={12} color={colors.muted} /> : null}
                  </>
                );
                return check.url ? (
                  <Tap
                    key={`${check.name}:${i}`}
                    label={`${check.name}, ${BUCKET_WORD[bucket]}. Open on GitHub`}
                    static
                    onPress={() => void Linking.openURL(check.url)}
                    style={[styles.line, { gap: 12, paddingVertical: 6, paddingStart: 2 }]}
                  >
                    {row}
                  </Tap>
                ) : (
                  <View key={`${check.name}:${i}`} style={[styles.line, { gap: 12, paddingVertical: 6, paddingStart: 2, minHeight: 44 }]}>
                    {row}
                  </View>
                );
              })}
              {checks.length > CHECKS_SHOWN && (
                <Tap
                  label={allChecks ? "Show fewer checks" : `Show all ${checks.length} checks`}
                  expanded={allChecks}
                  static
                  onPress={() => setAllChecks((v) => !v)}
                  style={[styles.line, { gap: 8 }]}
                >
                  <Icon name={allChecks ? "chevron.up" : "chevron.down"} size={11} color={colors.muted} />
                  <T variant="caption" tone="secondary">
                    {allChecks ? "Show fewer" : `Show all ${checks.length}`}
                  </T>
                </Tap>
              )}
            </PrSection>

            <PrSection title="Description">
              {detail.body.trim() ? (
                <Markdown text={detail.body} />
              ) : (
                <T variant="caption" tone="muted">
                  No description provided.
                </T>
              )}
            </PrSection>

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
      </ScrollView>
      {selected > 0 && open && (
        <View
          style={{
            position: "absolute",
            start: 0,
            end: 0,
            bottom: 0,
            paddingHorizontal: 24,
            paddingTop: 12,
            paddingBottom: Math.max(insets.bottom, 16),
            backgroundColor: colors.background,
          }}
        >
          <View style={{ width: "100%", maxWidth: 760, alignSelf: "center" }}>
            <Button icon="paperplane" onPress={() => openSheet("repair")}>
              {`Send ${count(selected, "comment")} to agent`}
            </Button>
          </View>
        </View>
      )}
    </View>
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
  const { colors } = useTheme();
  const where = entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ""}` : "";
  const review = reviewDecisionWord(entry.state);
  return (
    <View style={{ paddingVertical: 14, gap: 6, borderTopWidth: first ? 0 : 0.5, borderColor: colors.line }}>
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
