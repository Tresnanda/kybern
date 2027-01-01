// The pull request an agent in a sandbox wants to open: a card in the conversation, because it is work to read and not only a
// question. The same words and answers as the desktop (`packages/kybern-client/src/sandboxAgents.ts`).
import { LinearGradient } from "expo-linear-gradient";
import { useMemo, useState } from "react";
import { View } from "react-native";
import {
  PULL_REQUEST_ANSWERS,
  longPullRequestBody,
  pullRequestTitle,
  type PullRequestCardInput,
} from "../../../../packages/kybern-client/src/sandboxAgents";
import type { ApprovalDecision, ApprovalRequest } from "../state/protocol";
import { quietHeadings } from "../state/sandbox";
import { Markdown } from "../ui/Markdown";
import { Button, ErrorBanner, T, Tap } from "../ui/primitives";
import { MONO, radius, space, useTheme } from "../ui/theme";
import { errorText } from "../state/runtime";
import { haptics } from "../ui/haptics";
import { RequestCardShell, RequestHeader, respondApproval } from "./RequestCards";

export function useAnswer(approval: ApprovalRequest) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = async (decision: ApprovalDecision) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await respondApproval(approval, decision);
      haptics.success();
    } catch (e) {
      setError(errorText(e, "send your answer"));
      setBusy(false);
    }
  };
  return { busy, error, answer };
}

const HALF = { flexGrow: 1, minWidth: "47%" } as const;

/** No and yes, side by side and of one size, as on every approval. */
export function Choice({ no, yes, busy, disabled, error, answer }: { no: string; yes: { label: string; decision: ApprovalDecision }; disabled?: boolean } & ReturnType<typeof useAnswer>) {
  return (
    <>
      <ErrorBanner error={error} />
      {/* Large text puts them under each other, the yes on top, instead of cutting them. */}
      <View style={{ flexDirection: "row", flexWrap: "wrap-reverse", gap: 10 }}>
        <View style={HALF}>
          <Button disabled={busy} onPress={() => void answer({ decision: "deny" })}>
            {no}
          </Button>
        </View>
        <View style={HALF}>
          <Button role="prominent" busy={busy} disabled={disabled} onPress={() => void answer(yes.decision)}>
            {yes.label}
          </Button>
        </View>
      </View>
    </>
  );
}

/** How much of a long description shows before "Show more". */
const FOLDED = 132;

export function PullRequestCard({ approval, input }: { approval: ApprovalRequest; input: PullRequestCardInput }) {
  const { colors } = useTheme();
  const reply = useAnswer(approval);
  const long = longPullRequestBody(input.body);
  const body = useMemo(() => quietHeadings(input.body), [input.body]);
  const [open, setOpen] = useState(false);
  const title = pullRequestTitle(input);
  return (
    <RequestCardShell label={title}>
      <RequestHeader icon="arrow.triangle.pull" title={title} />
      <View style={{ borderRadius: radius.md, backgroundColor: colors.raised, padding: space.md, gap: space.md }}>
        <View style={{ gap: 4 }}>
          <T variant="label" selectable>
            {input.title}
          </T>
          <T variant="caption" tone="secondary">
            <T variant="caption" tone="secondary" style={{ fontFamily: MONO }}>{input.branch}</T>
            {" into "}
            <T variant="caption" tone="secondary" style={{ fontFamily: MONO }}>{input.base}</T>
          </T>
        </View>
        {!!input.body && (
          <View style={long && !open ? { maxHeight: FOLDED, overflow: "hidden" } : undefined}>
            <Markdown text={body} />
            {long && !open && (
              <LinearGradient pointerEvents="none" colors={[`${colors.raised}00`, colors.raised]} style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 32 }} />
            )}
          </View>
        )}
        {long && (
          <Tap
            label={open ? "Show less" : "Show the full description"}
            expanded={open}
            onPress={() => setOpen(!open)}
            style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center", marginVertical: -space.sm }}
          >
            <T variant="caption" tone="accent">
              {open ? "Show less" : "Show more"}
            </T>
          </Tap>
        )}
      </View>
      <Choice no={PULL_REQUEST_ANSWERS.deny} yes={{ label: PULL_REQUEST_ANSWERS.short, decision: { decision: "allow_once" } }} {...reply} />
    </RequestCardShell>
  );
}
