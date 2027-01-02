import * as Clipboard from "expo-clipboard";
import { useViewability } from "@legendapp/list/react-native";
import { router } from "expo-router";
import { memo, useCallback, useMemo, useState } from "react";
import { Linking, Platform, Share, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { GROUP_COPY, outsideChangeText } from "../../../../packages/kybern-client/src/groups";
import { pageAsker, pageRowDone } from "../../../../packages/kybern-client/src/browserOpen";
import { forkNotice, forkNoticeText } from "../../../../packages/kybern-client/src/forkMachine";
import { accountNotice } from "../../../../packages/kybern-client/src/accountNotices";
import { sandboxNotice } from "../../../../packages/kybern-client/src/sandboxRecovery";
import { ACCOUNT_WAIT_CONTINUE_FEATURE } from "../../../../packages/kybern-client/src/types";
import { hookWarningDetails, hookWarningHelp } from "../../../../packages/kybern-client/src/hookWarnings";
import { Details } from "../ui/Problem";
import { coordinatorCardLine } from "../../../../packages/kybern-client/src/coordinatorCards";
import { secretRequestInput } from "../../../../packages/kybern-client/src/secretRequest";
import { scheduleProposalInput, scheduleProposalRecord, scheduleProposalSaved } from "../../../../packages/kybern-client/src/scheduleTools.ts";
import { mcpProposalInput, mcpProposalRecord } from "../../../../packages/kybern-client/src/mcpProposals.ts";
import { plainTiming, timingPhrase } from "../../../../packages/kybern-client/src/scheduleFormat.ts";
import { agentResultItems, threadMessagePart } from "../../../../packages/kybern-client/src/delegations";
import {
  chosenAnswers,
  expiredQuestion,
  replyInChatMessage,
  requestRecord,
} from "../../../../packages/kybern-client/src/requestCards";
import { phoneCardSubject } from "../../../../packages/kybern-client/src/phoneCards";
import { pickRecordText, pickRequestInput } from "../../../../packages/kybern-client/src/pickRequest";
import { answerRowText, visualAnswerInput } from "../../../../packages/kybern-client/src/visualAnswer";
import { questionsFor } from "../../../../packages/kybern-client/src/userInput";
import { toolLine } from "../../../../packages/kybern-client/src/toolActivity";
import { displayCommand } from "../../../../packages/kybern-client/src/displayCommand";
import { commandOf } from "../../../../packages/kybern-client/src/signIn";
import type { LoginRecipe } from "../../../../packages/kybern-client/src/loginRecipes";
import { sendFollowUp } from "../state/followUp";
import { createNote } from "../state/notes";
import { type ApprovalDecision, type ApprovalRequest } from "../state/protocol";
import { errorText, getState, problemFor, rpc, threadStatus, threadSupports, useThreadConnection, useThreadValue } from "../state/runtime";
import { isSandboxQuestion } from "../state/sandbox";
import { mcpSignInLine } from "../state/mcpServers";
import { agentImageSource } from "../state/machineRequests";
import { type Block } from "../state/transcript";
import { SandboxNoticeRow } from "./Sandbox";
import type { ThreadRow, TreeRow } from "./workTreeModel";
import { isThought } from "./workTreeModel";
import { NarrationRow, RunRow, ThoughtRow, ToolChipRow, TreeRail, WorkedRow, memberAnchor } from "./WorkTree";
import { turnFooterText } from "../state/format";
import { isAsked, workDuration } from "../state/turnRows";
import { Markdown } from "../ui/Markdown";
import { replyPlainText } from "../kui/plainText";
import { AskBlock } from "../kui/AskBlock";
import { ReplyMarkdown } from "../kui/ReplyMarkdown";
import { uiMessageKey } from "../../../../packages/kybern-client/src/ui/replies.ts";
import { Button, ErrorBanner, Icon, IconButton, T, Tap, styles } from "../ui/primitives";
import { failedToast } from "../ui/failedToast";
import { showToast } from "../ui/Toast";
import { useStreamedText } from "../ui/useStreamedText";
import { space, useTheme } from "../ui/theme";
import { ApprovalPanel } from "./Approvals";
import { CoordinatorCardLine, IdleCompactionRow, RotationRow, SystemRowLine } from "./CoordinatorCards";
import { SessionClearedRow, SettingsChangedRow } from "./SessionMarkers";
import { EditedFilesCard, confirmRewind } from "./EditedFiles";
import { Lightbox } from "./Lightbox";
import { HistoryRow } from "./HistoryRow";
import { PrLinkCard } from "./PrLinkCard";
import { TurnProblemLine } from "./TurnProblem";
import { MessagePart } from "./MessagePart";
import { RequestRecordLine, SettledLine } from "./RequestCards";
import { SecretRequestLine } from "./SecretRequest";
import { UserMessageBubble } from "./UserMessageBubble";
import { InlineVisual } from "./Visual";
import { AgentsGroupRow, ProcessesRow, TaskWorkRow, ToolWorkRow, WorkSummaryRow, orchestrationRowFor } from "./WorkRow";
import { AuthedImage } from "../ui/AuthedImage";

/** "Waiting for Work until 15:00": continue now on the same account (where the thread's computer takes it), or stop waiting. */
function AccountWaitRow({ threadId, text }: { threadId: string; text: string }) {
  const [busy, setBusy] = useState(false);
  const run = (method: "threads.account_wait.continue" | "threads.interrupt", action: string) => {
    if (busy) return;
    setBusy(true);
    rpc(method, { thread_id: threadId })
      .catch((e) => failedToast(e, action, { params: { thread_id: threadId } }))
      .finally(() => setBusy(false));
  };
  const canContinue = threadSupports(threadId, ACCOUNT_WAIT_CONTINUE_FEATURE);
  return (
    <View style={{ paddingVertical: 8, gap: 4 }}>
      <T variant="caption" tone="secondary">{text}</T>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg }}>
        {canContinue ? (
          <Tap label="Continue now on the same account" disabled={busy} onPress={() => run("threads.account_wait.continue", "continue now")} style={{ minHeight: 44, justifyContent: "center" }}>
            <T variant="caption" tone="accent" style={{ fontWeight: "500" }}>Continue now</T>
          </Tap>
        ) : null}
        <Tap label="Cancel the wait" disabled={busy} onPress={() => run("threads.interrupt", "cancel the wait")} style={{ minHeight: 44, justifyContent: "center" }}>
          <T variant="caption" tone="accent">Cancel</T>
        </Tap>
      </View>
    </View>
  );
}

/** Quiet warning after a group worktree turn: a left-out repository's own checkout changed. Never reverted. */
function OutsideChangeRow({ block, threadId }: { block: Extract<Block, { kind: "outside_repo_changed" }>; threadId: string }) {
  const { colors } = useTheme();
  const text = outsideChangeText(block.repos.map((repo) => repo.name));
  const open = () => {
    const projectId = getState().threads.find((thread) => thread.id === threadId)?.project_id;
    if (projectId) router.push({ pathname: "/workspace", params: { projectId, tab: "Files", reveal: block.repos[0]?.repo } });
  };
  return (
    <View style={[styles.line, { gap: 8, marginVertical: 8 }]} accessibilityRole="alert">
      <Icon name="exclamationmark.triangle" size={14} color={colors.warning} />
      <T variant="caption" tone="secondary" style={{ flex: 1 }}>
        {text}
      </T>
      <Tap label={`${GROUP_COPY.outsideChangeOpen} ${block.repos.map((repo) => repo.name).join(", ")}`} onPress={open}>
        <T variant="caption" tone="accent" style={{ fontWeight: "500" }}>
          {GROUP_COPY.outsideChangeOpen}
        </T>
      </Tap>
    </View>
  );
}

/** A page a command in the agent's session tried to open: a link that opens in this device's browser, or Dismiss. */
function PageRow({ block, threadId }: { block: Extract<Block, { kind: "browser_open" }>; threadId: string }) {
  const { colors } = useTheme();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { request, resolution } = block;
  const here = Platform.OS === "ios" ? (Platform.isPad ? "iPad" : "iPhone") : "this phone";
  const resolve = async (outcome: "opened" | "dismissed") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (outcome === "opened") await Linking.openURL(request.url);
      await rpc("threads.browser.resolve", { thread_id: threadId, request_id: request.id, outcome, ...(outcome === "opened" ? { opened_on: here } : {}) });
    } catch (e) {
      setError(errorText(e, outcome === "opened" ? "open the page" : "dismiss the page"));
    } finally {
      setBusy(false);
    }
  };
  if (resolution) return <SettledLine icon={resolution.outcome === "opened" ? "checkmark" : "globe"} text={pageRowDone(request, resolution).replaceAll("`", "")} />;
  return (
    <View style={{ gap: space.xs }}>
      <View style={[styles.line, { gap: space.sm }]}>
        <Icon name="globe" size={14} color={colors.muted} />
        <Tap label={`Open ${request.host}`} onPress={() => void resolve("opened")} style={{ flex: 1, minHeight: 44, justifyContent: "center" }}>
          <T variant="caption" tone="secondary">
            {`${pageAsker(request, request.machine_name)} wants to open `}
            <T variant="caption" tone="accent" style={{ fontWeight: "500" }}>{request.host}</T>
          </T>
        </Tap>
        <Tap label={`Dismiss ${request.host}`} onPress={() => void resolve("dismissed")} style={{ minHeight: 44, justifyContent: "center" }}>
          <T variant="caption" tone="secondary">Dismiss</T>
        </Tap>
      </View>
      {error ? <T variant="caption" tone="negative">{error}</T> : null}
    </View>
  );
}

/** An MCP gateway Sign in card, as a line: the sign-in is done on a computer, never from the phone (D15). */
function McpSignInRow({ block, threadId }: { block: Extract<Block, { kind: "mcp_sign_in" }>; threadId: string }) {
  const { colors } = useTheme();
  const machine = useThreadConnection(threadId).name;
  const line = mcpSignInLine(block.request, block.resolution, machine);
  if (!line) return null;
  if (line.done) return <SettledLine icon="checkmark" text={line.text} />;
  return (
    <View style={[styles.line, { gap: space.sm, minHeight: 28 }]}>
      <Icon name="key" size={14} color={colors.muted} />
      <T variant="caption" tone="secondary" style={{ flex: 1 }}>
        {line.text}
      </T>
    </View>
  );
}

/** Kybern's own row ("Setup started") above the user's words, which keep their bubble. */
function SystemRowMessage({ block, threadId }: { block: Extract<Block, { kind: "user" }>; threadId: string }) {
  const rows = block.message.parts.flatMap((part) => (part.type === "system_row" ? [part] : []));
  const own = useMemo(() => ({ ...block, message: { ...block.message, parts: block.message.parts.filter((part) => part.type !== "system_row") } }), [block]);
  return (
    <View>
      {rows.map((row, index) => <SystemRowLine key={index} text={row.text} />)}
      {own.message.parts.length > 0 && <UserMessageBubble block={own} threadId={threadId} />}
    </View>
  );
}

const threadLive = (threadId: string) => ["running", "awaiting-approval"].includes(threadStatus(threadId) ?? "");

/** One virtual row of the conversation. Each block keeps its own September margins. */
export const TranscriptRow = memo(function TranscriptRow({
  row,
  threadId,
  focused,
  expansions,
  onToggleWork,
}: {
  row: ThreadRow;
  threadId: string;
  focused: boolean;
  expansions: Map<string, boolean>;
  onToggleWork: (turnId: string) => void;
}) {
  const { colors } = useTheme();
  const [visible, setVisible] = useState(false);
  useViewability(
    useCallback((token) => setVisible(token.isViewable), []),
    "transcript",
  );
  if (row.kind === "worked") return <WorkedRow row={row} onToggle={() => onToggleWork(row.turnId)} />;
  if (row.kind === "run") return <RunRow row={row} onToggle={() => onToggleWork(row.toggle)} />;
  if (row.kind === "member")
    return <TreeMember row={row} threadId={threadId} active={focused && visible} expansions={expansions} />;
  if (row.kind === "work")
    return (
      <View style={{ marginBottom: 12 }}>
        <WorkSummaryRow label={row.label} failed={row.failed} expanded={row.expanded} onPress={() => onToggleWork(row.turnId)} />
      </View>
    );
  if (row.kind === "agents")
    return (
      <View style={{ marginBottom: 12 }}>
        <AgentsGroupRow launches={row.launches} threadId={row.threadId} expanded={row.expanded} onPress={() => onToggleWork(row.turnId)} />
      </View>
    );
  if (row.kind === "processes")
    return (
      <View style={{ marginBottom: 5 }}>
        <ProcessesRow threadId={row.threadId} tasks={row.tasks} />
      </View>
    );
  if (row.kind === "files")
    return (
      <View style={{ marginBottom: 12 }}>
        <EditedFilesCard threadId={row.threadId} turnId={row.turnId} />
      </View>
    );
  return (
    <View
      style={
        row.nested
          ? {
              marginStart: 7,
              paddingStart: 14,
              borderStartWidth: 1,
              borderColor: colors.line,
              paddingBottom: 8,
            }
          : undefined
      }
    >
      <TranscriptBlock
        block={row.block}
        threadId={threadId}
        active={focused && visible}
        expansions={expansions}
        grouped
        thinking={row.thinking}
        signIn={row.signIn}
      />
    </View>
  );
});

/** One step on the work tree: a call, a process, reasoning, narration, or any other settled block. */
function TreeMember({
  row,
  threadId,
  active,
  expansions,
}: {
  row: Extract<TreeRow, { kind: "member" }>;
  threadId: string;
  active: boolean;
  expansions: Map<string, boolean>;
}) {
  const key = `tree:${row.key}`;
  const [expanded, setExpandedValue] = useState(() => expansions.get(key) ?? false);
  const toggle = () => {
    expansions.set(key, !expanded);
    setExpandedValue(!expanded);
  };
  const block = row.block;
  let content: React.ReactNode;
  if (block.kind === "assistant" && isThought(row))
    content = <ThoughtRow block={block} thinking={row.thinking} expanded={expanded} onToggle={toggle} />;
  else if (block.kind === "assistant" && row.part === "text") content = <NarrationRow block={block} threadId={threadId} active={active} />;
  else if (block.kind === "tool")
    content = <ToolChipRow block={block} threadId={threadId} signIn={row.signIn} expanded={expanded} onToggle={toggle} status={row.depth === 0} />;
  else if (block.kind === "runtime_task") content = <TaskWorkRow task={block.task} />;
  else content = <TranscriptBlock block={block} threadId={threadId} active={active} expansions={expansions} grouped thinking={row.thinking} />;
  return (
    <TreeRail place={row} anchor={memberAnchor(row)}>
      {content}
    </TreeRail>
  );
}

/** "12:51 · 3m 43s" in the phone's own clock convention; see `turnFooterText`. */
const clockTime = (date: Date) => date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function turnFooter(block: Extract<Block, { kind: "turn_end" }>) {
  return turnFooterText(block, clockTime, workDuration);
}

/** What a settled approval leaves in the transcript: the shared record when there is one, else one plain line. */
function SettledApproval({
  approval,
  decision,
  auto,
  answeredBy,
  threadId,
}: {
  approval: ApprovalRequest;
  decision: ApprovalDecision | null;
  auto?: boolean;
  answeredBy?: Extract<Block, { kind: "approval" }>["answeredBy"];
  threadId: string;
}) {
  const live = threadLive(threadId);
  const secret = secretRequestInput(approval);
  if (secret) return <SecretRequestLine input={secret} decision={decision} />;
  const schedule = scheduleProposalInput(approval);
  if (schedule) {
    // Drawn once the card was answered or its turn ended, so never the waiting card: `live` is false for the words.
    const record = scheduleProposalRecord(schedule, decision, false)!;
    // The daemon's words describe the proposal as made; the timing that was saved (edited, or a plain cron line) reads
    // from the timing itself.
    const saved = scheduleProposalSaved(schedule, decision);
    return <RequestRecordLine record={record.tone === "done" ? { ...record, detail: timingPhrase(plainTiming((saved ?? schedule.draft).timing)) } : record} />;
  }
  const mcp = mcpProposalInput(approval);
  if (mcp) return <RequestRecordLine record={mcpProposalRecord(mcp, decision, false)!} />;
  const card = decision ? coordinatorCardLine(approval, decision) : null;
  if (card) return <CoordinatorCardLine parts={card} decision={decision} />;
  const record = requestRecord(approval, decision, live, undefined, answeredBy);
  if (record)
    return (
      <RequestRecordLine record={record}>
        {expiredQuestion(approval, decision) && <ReplyInChat approval={approval} threadId={threadId} />}
      </RequestRecordLine>
    );
  const pick = pickRequestInput(approval);
  if (pick) return <SettledLine icon="viewfinder" text={pickRecordText(pick, decision, live)} tone={decision?.decision === "submit" ? "positive" : "secondary"} />;
  const visual = visualAnswerInput(approval);
  if (visual) return <SettledLine icon="viewfinder" text={answerRowText(visual.title, decision)} />;
  const denied = decision?.decision === "deny";
  const phones = phoneCardSubject(approval);
  if (phones) return <SettledLine icon={denied ? "xmark.circle" : "checkmark.circle"} tone={denied ? "secondary" : "positive"} text={`${denied ? "Declined" : "Allowed"} ${phones}`} />;
  const chosen = chosenAnswers(approval, decision);
  if (chosen.length)
    return <SettledLine icon="checkmark.circle" tone="positive" text={`You chose ${chosen.map((answer) => `“${answer}”`).join(", ")}`} />;
  if (questionsFor(approval).length)
    return <SettledLine icon={denied ? "xmark.circle" : "checkmark.circle"} text={denied ? "You declined the question" : "You answered the question"} />;
  const activity = toolLine({ id: approval.id, name: approval.tool_name, input: approval.input }, true);
  const target = activity.kind === "command" ? displayCommand(commandOf(approval.input) || activity.detail, { max: 120 }).text : activity.detail;
  const what = `${activity.verb.toLowerCase()}${target ? ` ${target}` : ""}`;
  return (
    <SettledLine
      icon={denied ? "xmark.circle" : "checkmark.circle"}
      tone={denied ? "secondary" : "positive"}
      text={denied ? `Declined: ${what}` : auto ? `Allowed automatically: ${what}` : `Allowed: ${what}`}
    />
  );
}

/** A question a restart cut off: its options go back as a message instead. */
function ReplyInChat({ approval, threadId }: { approval: ApprovalRequest; threadId: string }) {
  const [sent, setSent] = useState("");
  const question = questionsFor(approval).find((q) => q.options.length && !q.secret);
  if (!question) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingStart: 22 }}>
      {question.options.slice(0, 4).map((option) => (
        <Button
          key={option.label}
          size="medium"
          disabled={!!sent}
          onPress={() => {
            setSent(option.label);
            void sendFollowUp(threadId, replyInChatMessage(question.title, option.label)).catch((e) => {
              setSent("");
              failedToast(e, "send your answer", { params: { thread_id: threadId } });
            });
          }}
        >
          {sent === option.label ? "Sent" : option.label}
        </Button>
      ))}
    </View>
  );
}

/** The reasoning disclosure: a one-line preview while live, the full text (capped) when opened. */
function Reasoning({ text, thinking, expanded, onToggle }: { text: string; thinking: boolean; expanded: boolean; onToggle: (open: boolean) => void }) {
  const { colors } = useTheme();
  const [all, setAll] = useState(false);
  const last = useMemo(() => text.trim().split("\n").filter(Boolean).at(-1) ?? "", [text]);
  return (
    <>
      <Tap
        label={expanded ? "Hide reasoning" : "Show reasoning"}
        expanded={expanded}
        onPress={() => onToggle(!expanded)}
        hitSlop={{ top: 12, bottom: 12 }}
        style={[styles.line, { gap: 7, alignSelf: "flex-start" }]}
      >
        <Icon name="lightbulb" size={14} color={colors.muted} />
        <T variant="caption" tone="secondary">
          {thinking ? "Thinking" : "Thought process"}
        </T>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={9} color={colors.muted} />
      </Tap>
      {!expanded && thinking && !!last && (
        <T variant="caption" tone="muted" numberOfLines={1} style={{ paddingStart: 21 }}>
          {last}
        </T>
      )}
      {expanded && (
        <Animated.View
          entering={FadeIn.duration(160)}
          exiting={FadeOut.duration(120)}
          style={{ paddingStart: 14, borderStartWidth: 1, borderColor: colors.line }}
        >
          <T variant="caption" tone="secondary" selectable numberOfLines={all ? undefined : 12}>
            {text}
          </T>
          {!all && text.split("\n").length > 12 && (
            <Tap label="Show all reasoning" onPress={() => setAll(true)} style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}>
              <T variant="caption" tone="accent">
                Show all
              </T>
            </Tap>
          )}
        </Animated.View>
      )}
    </>
  );
}

/** Copy, Share and Save to note under a finished answer: the September icon row. A block in the answer goes as its words. */
function AnswerActions({ text, messageKey, threadId }: { text: string; messageKey: string; threadId: string }) {
  const [copied, setCopied] = useState(false);
  const plain = () => replyPlainText(text, messageKey);
  return (
    <View style={{ flexDirection: "row", gap: 0, marginStart: -12 }}>
      <IconButton
        name={copied ? "checkmark" : "doc.on.doc"}
        label={copied ? "Copied response" : "Copy response"}
        onPress={() => {
          void plain().then(Clipboard.setStringAsync).then(() => setCopied(true));
        }}
      />
      <IconButton name="square.and.arrow.up" label="Share response" onPress={() => void plain().then((message) => Share.share({ message }))} />
      <IconButton
        name="doc.badge.plus"
        label="Save response to a note"
        onPress={() => {
          const projectId = getState().threads.find((thread) => thread.id === threadId)?.project_id ?? null;
          void plain()
            .then((body) => createNote({ projectId, body }))
            .then((note) =>
              showToast("Saved to a new note", {
                title: "Open",
                onPress: () => router.push({ pathname: "/note", params: { id: note.id } }),
              }),
            )
            .catch((e) => failedToast(e, "save the note"));
        }}
      />
    </View>
  );
}

function AgentImage({ block, threadId }: { block: Extract<Block, { kind: "image" }>; threadId: string }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const source = agentImageSource(threadId, block.source);
  return (
    <>
      <Tap label="Image from the agent. Open full screen" onPress={() => setOpen(true)} static style={{ marginVertical: 12 }}>
        <AuthedImage
          source={source}
          accessibilityIgnoresInvertColors
          style={{ width: "100%", height: 240, borderRadius: 16, backgroundColor: colors.raised }}
          resizeMode="contain"
        />
      </Tap>
      {open && <Lightbox source={source} label="Image from the agent" onClose={() => setOpen(false)} />}
    </>
  );
}

/** A turn that ended in a failure: the words and fix, with the provider's own text behind Show details. */
function TurnFailure({ error, threadId }: { error: string; threadId: string }) {
  const problem = useMemo(() => problemFor(error, "finish this turn", { params: { thread_id: threadId } }), [error, threadId]);
  return <ErrorBanner error={problem} />;
}

export const TranscriptBlock = memo(function TranscriptBlock({
  block,
  threadId,
  active = true,
  expansions,
  grouped = false,
  thinking = block.kind === "assistant" && !block.complete,
  signIn,
}: {
  block: Block;
  threadId: string;
  active?: boolean;
  expansions?: Map<string, boolean>;
  grouped?: boolean;
  /** Still receiving reasoning; a turn's transcript knows this from its tail. */
  thinking?: boolean;
  signIn?: LoginRecipe;
}) {
  const { colors } = useTheme();
  const expansionKey = `${block.kind}:${block.id}`;
  const [expanded, setExpandedValue] = useState(() => expansions?.get(expansionKey) ?? false);
  const setExpanded = (value: boolean) => {
    expansions?.set(expansionKey, value);
    setExpandedValue(value);
  };
  const question = block.kind === "approval" && !block.decision && isSandboxQuestion(block.approval) ? block.approval.id : null;
  const onPanel = useThreadValue(threadId, (snapshot) => !!question && snapshot.pendingApprovals.some((a) => a.id === question));
  switch (block.kind) {
    case "user": {
      // Messages between agents and delegated results read as notices, not as the user's own bubble.
      if (threadMessagePart(block.message.parts) || agentResultItems(block.message.parts))
        return (
          <View style={{ marginVertical: 12, gap: 8 }}>
            {block.message.parts.map((part, index) => (
              <MessagePart key={index} part={part} owner={{ threadId }} />
            ))}
          </View>
        );
      if (block.message.parts.some((part) => part.type === "system_row")) return <SystemRowMessage block={block} threadId={threadId} />;
      return <UserMessageBubble block={block} threadId={threadId} />;
    }
    case "assistant":
      return (
        <View style={{ paddingBottom: 18, gap: 10 }}>
          {!!block.thinking && <Reasoning text={block.thinking} thinking={thinking} expanded={expanded} onToggle={setExpanded} />}
          {!!block.text && <StreamedMarkdown text={block.text} complete={block.complete} active={active} messageKey={uiMessageKey(block)} threadId={threadId} />}
          {block.complete && !grouped && !!block.text && <AnswerActions text={block.text} messageKey={uiMessageKey(block)} threadId={threadId} />}
        </View>
      );
    case "tool":
      return (
        <View style={{ marginBottom: 5 }}>
          {orchestrationRowFor(block, threadId) ?? <ToolWorkRow block={block} threadId={threadId} signIn={signIn} expanded={expanded} onToggle={setExpanded} />}
        </View>
      );
    case "approval": {
      // The panel over the composer asks it; the conversation keeps what was answered.
      if (onPanel) return null;
      // A summoned card whose turn ended unanswered reads as its record ("ended with the turn").
      const ended = !block.decision && !threadLive(threadId) && (!!requestRecord(block.approval, null, false) || !!scheduleProposalInput(block.approval) || !!mcpProposalInput(block.approval));
      const plain =
        block.decision || ended ? (
          <View style={{ paddingVertical: 8 }}>
            <SettledApproval approval={block.approval} decision={block.decision} auto={block.auto} answeredBy={block.answeredBy} threadId={threadId} />
          </View>
        ) : (
          <View style={{ marginVertical: 14 }}>
            <ApprovalPanel approval={block.approval} />
          </View>
        );
      return isAsked(block) ? <AskBlock block={block} threadId={threadId} active={active} plain={plain} /> : plain;
    }
    case "notice": {
      // Every hook of a call that gave no answer is one row: the cause in a sentence, each hook behind "Show details".
      if (block.hooks) {
        const help = hookWarningHelp(block.hooks);
        return (
          <View style={{ paddingVertical: 12, gap: 4 }}>
            <T variant="caption" tone="secondary">{block.text}</T>
            {help ? <T variant="caption" tone="secondary">{help}</T> : null}
            <Details text={hookWarningDetails(block.hooks)} />
          </View>
        );
      }
      // A thread waiting for its account's limit to reset offers Continue now and Cancel until the wait ends.
      if (accountNotice(block.data)?.kind === "account_wait") return <AccountWaitRow threadId={threadId} text={block.text} />;
      if (sandboxNotice(block.data)) return <SandboxNoticeRow threadId={threadId} block={block} />;
      // A fork notice ("Forked to satyamas") offers the new thread, on the machine that holds it.
      const fork = block.data ? forkNotice(block.data) : null;
      const open = fork?.threadId ?? null;
      return (
        <View style={[styles.line, { gap: 8, paddingVertical: open ? 0 : 12 }]}>
          <T variant="caption" tone={block.level === "error" ? "negative" : "secondary"} style={{ flexShrink: 1 }}>
            {fork ? forkNoticeText(fork, block.text) : block.text}
          </T>
          {open ? (
            <Tap label={`Open the thread on ${fork!.machineName}`} onPress={() => router.push({ pathname: "/thread/[id]", params: { id: open } })} style={{ minHeight: 44, justifyContent: "center" }}>
              <T variant="caption" tone="accent">Open</T>
            </Tap>
          ) : null}
        </View>
      );
    }
    case "runtime_task":
      return (
        <View style={{ marginBottom: 5 }}>
          <TaskWorkRow task={block.task} />
        </View>
      );
    case "turn_end":
      return (
        // Sits close under the answer: the footer belongs to it (owner: too much air between them).
        <View style={{ marginTop: -6, marginBottom: 22, gap: 6 }}>
          {block.error && <TurnProblemLine threadId={threadId} turnId={block.turnId} error={block.error} problem={block.problem} fallback={<TurnFailure error={block.error} threadId={threadId} />} />}
          <View style={styles.spread}>
            <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {turnFooter(block)}
            </T>
            <Tap
              label="Rewind to before this turn"
              hitSlop={14}
              // A 15 pt glyph in a 15 pt box: hitSlop keeps the 44 pt target without padding the row.
              style={{ minHeight: 0, minWidth: 0 }}
              onPress={() => confirmRewind(threadId, block.turnId)}
            >
              <Icon name="clock.arrow.circlepath" size={15} color={colors.muted} />
            </Tap>
          </View>
        </View>
      );
    case "outside_repo_changed":
      return <OutsideChangeRow block={block} threadId={threadId} />;
    case "browser_open":
      return (
        <View style={{ marginVertical: 8 }}>
          <PageRow block={block} threadId={threadId} />
        </View>
      );
    case "mcp_sign_in":
      return (
        <View style={{ marginVertical: 8 }}>
          <McpSignInRow block={block} threadId={threadId} />
        </View>
      );
    case "pull_request":
      return (
        <View style={{ marginVertical: 8 }}>
          <PrLinkCard link={block.link} threadId={threadId} />
        </View>
      );
    case "rotation":
      return <RotationRow block={block} threadId={threadId} />;
    case "idle_compaction":
      return <IdleCompactionRow block={block} />;
    case "session_cleared":
      return <SessionClearedRow />;
    case "settings_changed":
      return (
        <View style={{ marginBottom: 8 }}>
          <SettingsChangedRow block={block} threadId={threadId} />
        </View>
      );
    case "history":
      return <HistoryRow block={block} />;
    case "reverted":
      return (
        <T variant="caption" tone="secondary" style={{ paddingVertical: 8 }}>
          Restored checkpoint {block.commit.slice(0, 7)}
        </T>
      );
    case "visual":
      return (
        <View style={{ marginVertical: 12 }}>
          <InlineVisual block={block} threadId={threadId} />
        </View>
      );
    case "image":
      return <AgentImage block={block} threadId={threadId} />;
  }
});

const StreamedMarkdown = memo(function StreamedMarkdown({
  text,
  complete,
  active,
  messageKey,
  threadId,
}: {
  text: string;
  complete: boolean;
  active: boolean;
  messageKey: string;
  threadId: string;
}) {
  const shown = useStreamedText(text, complete, active);
  // ```ui fences become Kybern UI blocks (src/kui); everything else is the reply's Markdown.
  return <ReplyMarkdown text={shown} complete={complete && shown === text} active={active} messageKey={messageKey} threadId={threadId} />;
});
