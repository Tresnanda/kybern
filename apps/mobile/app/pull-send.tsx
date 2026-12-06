// Check a pull request out, or send its selected comments to an agent, laid out like the
// September Send to agent sheet. Both need
// a conversation with its own worktree in the project: one that already exists, or a new one
// started with the computer's default agent.
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { selectedReviewFindings } from "../../../packages/kybern-client/src/prReview";
import { repairBlocked, repairChoices } from "../../../packages/kybern-client/src/pullRequests";
import { count } from "../src/state/format";
import { usePullRequest } from "../src/state/pulls";
import { errorText, useApp } from "../src/state/runtime";
import { threadStatus } from "../src/state/status";
import { Choice, ChoiceGroup, PrSection } from "../src/features/PullRequests";
import { Button, ErrorBanner, T } from "../src/ui/primitives";
import { showToast } from "../src/ui/Toast";
import { haptics } from "../src/ui/haptics";
import { SheetChrome, SheetTitle } from "../src/features/PageChrome";

export default function PullSendSheet() {
  const { projectId = "", number: raw = "0", mode = "repair", repo } = useLocalSearchParams<{
    projectId: string;
    number: string;
    repo?: string;
    mode?: "repair" | "checkout";
  }>();
  const number = Number(raw);
  const app = useApp();
  const pr = usePullRequest(projectId, number, repo);
  const choices = repairChoices(app.threads, projectId);
  const [choice, setChoice] = useState<string | null>(null);
  const [error, setError] = useState("");
  const chosen = choice ?? pr.linked?.id ?? "new";
  const target = chosen === "new" ? undefined : choices.find((t) => t.id === chosen);
  const findings = selectedReviewFindings(pr.draft);
  const repair = mode !== "checkout";
  const blocked = repairBlocked(target);
  const disabled = !pr.detail || blocked || !!pr.busy || (repair && findings.length === 0);

  async function go() {
    setError("");
    try {
      const thread = repair ? await pr.repair(chosen) : await pr.checkout(chosen);
      haptics.success();
      showToast(repair ? "Sent to the agent" : `Checked out #${number}`);
      router.back();
      router.push({ pathname: "/thread/[id]", params: { id: thread } });
    } catch (e) {
      setError(errorText(e, { action: "send to the agent", ...(repair ? { note: "Your selection is kept." } : {}) }));
    }
  }
  return (
    <>
      <SheetChrome title={repair ? "Send to agent" : `Check out #${number}`} done="Cancel" doneLabel={repair ? "Cancel sending" : "Cancel checkout"} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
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
        <SheetTitle title={repair ? "Send to agent" : `Check out #${number}`} style={{ marginBottom: 8 }} />
        <T variant="caption" tone="secondary">
          {repair
            ? "The agent repairs this branch with your selected comments. You review and merge on GitHub."
            : "The pull request's branch is checked out in the conversation's worktree."}
        </T>

        <PrSection title="Conversation">
          <ChoiceGroup>
            <Choice
              label="New conversation"
              detail="Default agent, own worktree"
              icon="plus"
              selected={chosen === "new"}
              onPress={() => setChoice("new")}
            />
            {choices.map((thread) => {
              const busy = repairBlocked(thread);
              return (
                <Choice
                  key={thread.id}
                  label={thread.title || "Untitled"}
                  detail={busy ? `${threadStatus(thread.status).word} · finish it first` : thread.worktree?.branch}
                  icon="text.bubble"
                  selected={chosen === thread.id}
                  disabled={busy}
                  onPress={() => setChoice(thread.id)}
                />
              );
            })}
          </ChoiceGroup>
          {!choices.length && (
            <T variant="caption" tone="muted" style={{ marginTop: 6 }}>
              No conversation in this project has its own worktree yet.
            </T>
          )}
        </PrSection>

        {repair && (
          <PrSection title="Comments" aside={findings.length ? String(findings.length) : undefined}>
            {findings.length ? (
              <View style={{ gap: 10 }}>
                {findings.slice(0, 5).map((entry) => (
                  <View key={`${entry.id}`} style={{ gap: 2 }}>
                    <T variant={entry.path ? "code" : "label"} numberOfLines={1} ellipsizeMode="middle">
                      {entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ""}` : entry.author}
                    </T>
                    <T variant="caption" tone="secondary" numberOfLines={2}>
                      {entry.body}
                    </T>
                  </View>
                ))}
                {findings.length > 5 && (
                  <T variant="caption" tone="muted">
                    {`${findings.length - 5} more`}
                  </T>
                )}
              </View>
            ) : (
              <T variant="caption" tone="muted">
                Select comments on the pull request first.
              </T>
            )}
          </PrSection>
        )}

        <ErrorBanner error={error || pr.error} />
        <View style={{ marginTop: 24 }}>
          <Button
            busy={pr.busy === "repair" || pr.busy === "checkout"}
            disabled={disabled}
            onPress={() => void go()}
          >
            {repair ? `Send ${count(findings.length, "comment")}` : "Check out"}
          </Button>
        </View>
      </ScrollView>
    </>
  );
}
