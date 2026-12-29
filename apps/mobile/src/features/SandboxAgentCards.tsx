// The two cards of agents that work in sandboxes: may they use them for this project, and the pull request one of them wants to
// open. The same words and answers as the desktop (`packages/kybern-client/src/sandboxAgents.ts`).
import { LinearGradient } from "expo-linear-gradient";
import { useMemo, useState } from "react";
import { View } from "react-native";
import {
  PULL_REQUEST_ANSWERS,
  longPullRequestBody,
  pullRequestTitle,
  SANDBOX_AGENTS_ANSWERS,
  sandboxAgentsAllows,
  sandboxAgentsTitle,
  type PullRequestCardInput,
} from "../../../../packages/kybern-client/src/sandboxAgents";
import type { ApprovalRequest, SandboxAgentsCardInput } from "../state/protocol";
import { quietHeadings } from "../state/sandbox";
import { Markdown } from "../ui/Markdown";
import { T, Tap } from "../ui/primitives";
import { ServiceTile } from "../ui/ServiceTile";
import { MONO, radius, space, useTheme } from "../ui/theme";
import { RequestCardShell, RequestHeader } from "./RequestCards";
import { Choice, LastingChoice, useAnswer } from "./SandboxCards";

export function SandboxAgentsCard({ approval, input }: { approval: ApprovalRequest; input: SandboxAgentsCardInput }) {
  const reply = useAnswer(approval);
  const title = sandboxAgentsTitle(input);
  return (
    <RequestCardShell label={title}>
      <RequestHeader mark={<ServiceTile service={input.service} size={22} />} title={title} meta={sandboxAgentsAllows(input)} />
      <LastingChoice once={SANDBOX_AGENTS_ANSWERS.once} lasting={SANDBOX_AGENTS_ANSWERS.project} always={{ decision: "allow_always" }} {...reply} />
    </RequestCardShell>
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
