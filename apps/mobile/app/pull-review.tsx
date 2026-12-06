// Review a pull request: comment, approve or request changes, laid out like the September
// Send to agent sheet. The text is the
// shared review draft, so it survives closing the sheet and is never sent against a newer
// commit than the one it was written for.
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import {
  clearReviewDraft,
  reuseReviewDraftText,
  reviewDraftIsStale,
} from "../../../packages/kybern-client/src/prReview";
import type { PrActionKind } from "../src/state/protocol";
import { usePullRequest } from "../src/state/pulls";
import { errorText } from "../src/state/runtime";
import { Choice, ChoiceGroup, PrSection } from "../src/features/PullRequests";
import { Button, ErrorBanner, Field, T } from "../src/ui/primitives";
import type { IconName } from "../src/ui/icons";
import { showToast } from "../src/ui/Toast";
import { useTheme } from "../src/ui/theme";
import { haptics } from "../src/ui/haptics";
import { SheetChrome, SheetTitle } from "../src/features/PageChrome";

type Kind = Extract<PrActionKind, "comment" | "approve" | "request_changes">;
const KINDS: readonly { value: Kind; label: string; detail: string; icon: IconName }[] = [
  { value: "comment", label: "Comment", detail: "Feedback without a verdict", icon: "text.bubble" },
  { value: "approve", label: "Approve", detail: "Ready to merge", icon: "checkmark.circle" },
  { value: "request_changes", label: "Request changes", detail: "Must be addressed before merging", icon: "exclamationmark.circle" },
];
const VERB: Record<Kind, string> = { comment: "Post comment", approve: "Approve", request_changes: "Request changes" };
const DONE: Record<Kind, string> = { comment: "Comment posted", approve: "Pull request approved", request_changes: "Changes requested" };

export default function PullReviewSheet() {
  const { projectId = "", number: raw = "0", repo } = useLocalSearchParams<{ projectId: string; number: string; repo?: string }>();
  const number = Number(raw);
  const { colors } = useTheme();
  const pr = usePullRequest(projectId, number, repo);
  const [kind, setKind] = useState<Kind>("comment");
  const [error, setError] = useState("");
  const head = pr.detail?.head_sha;
  const stale = head ? reviewDraftIsStale(pr.draft, head) : false;
  const body = pr.draft.body;
  const needsText = kind !== "approve";
  async function submit() {
    setError("");
    try {
      await pr.act(kind);
      haptics.success();
      showToast(DONE[kind]);
      router.back();
    } catch (e) {
      setError(errorText(e, { action: "send your review", note: "Your review is kept." }));
    }
  }
  return (
    <>
      <SheetChrome title={`Review #${number}`} done="Cancel" doneLabel="Cancel review" />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: 24,
          paddingTop: 4,
          paddingBottom: 40,
          width: "100%",
          maxWidth: 760,
          alignSelf: "center",
        }}
      >
        <SheetTitle title={`Review #${number}`} style={{ marginBottom: 8 }} />
        {pr.detail && (
          <T tone="secondary" numberOfLines={2}>
            <T tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {`#${number}`}
            </T>
            {`  ${pr.detail.pull_request.title}`}
          </T>
        )}
        <PrSection title="Your review">
          <ChoiceGroup>
            {KINDS.map((option) => (
              <Choice
                key={option.value}
                label={option.label}
                detail={option.detail}
                icon={option.icon}
                selected={kind === option.value}
                onPress={() => setKind(option.value)}
              />
            ))}
          </ChoiceGroup>
        </PrSection>
        <View style={{ marginTop: 24, gap: 16 }}>
        <Field
          label={kind === "approve" ? "Comment (optional)" : kind === "comment" ? "Comment" : "What needs to change"}
          value={body}
          onChangeText={(text) => pr.update({ body: text })}
          placeholder={kind === "request_changes" ? "Describe the changes you need" : "Leave a comment"}
          multiline
          style={{ minHeight: 160, textAlignVertical: "top" }}
        />
        {stale && (
          <View style={{ gap: 12, padding: 14, borderRadius: 15, backgroundColor: colors.warningSoft }}>
            <T variant="caption" tone="warning">
              This review was written for an earlier commit. Read the current changes, then use the text again or clear it.
            </T>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Button
                role="tinted"
                size="medium"
                onPress={() => {
                  try {
                    pr.update(reuseReviewDraftText(pr.draft, head!));
                  } catch (e) {
                    setError(errorText(e, "reuse your review"));
                  }
                }}
              >
                Use for current commit
              </Button>
              <Button role="plain" size="medium" onPress={() => pr.update(clearReviewDraft(pr.draft))}>
                Clear
              </Button>
            </View>
          </View>
        )}
        <ErrorBanner error={error || pr.error} />
        <Button
          busy={pr.busy === kind}
          disabled={!pr.detail || stale || (needsText && !body.trim()) || !!pr.busy}
          onPress={() => void submit()}
        >
          {VERB[kind]}
        </Button>
        </View>
      </ScrollView>
    </>
  );
}
