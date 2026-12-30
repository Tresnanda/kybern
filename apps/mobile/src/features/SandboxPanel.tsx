// What a sandbox needs from the person, on the panel the composer grows into (`components/liquid/GrowingSurface.tsx`): a
// question, one at a time, or the way out when it couldn't start or is gone. Which one, and the phone's short words, are in
// `state/sandbox.ts`; the answers are the desktop's. The Activity page asks the same questions in a card.
//
//   ┌──────────────── ▁▁ ────────────────┐   pulled down or tapped: the panel folds into the line above the composer
//   │ [tile]  Copy env files?            │
//   │         Agents in this sandbox …   │
//   │ ( what it is about; scrolls )      │
//   │ [ Don’t copy ]        [ Copy ]     │
//   └────────────────────────────────────┘
import { router } from "expo-router";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { AccessibilityInfo, ScrollView, useWindowDimensions, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { KeyboardController, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";
import { SANDBOX_AGENTS_ANSWERS, sandboxAgentsAllows, sandboxAgentsCardInput, sandboxAgentsTitle } from "../../../../packages/kybern-client/src/sandboxAgents";
import { allowSandboxOnce, higherSandboxLimit, raiseSandboxLimit, sandboxLimitAnswers, sandboxLimitCardInput } from "../../../../packages/kybern-client/src/sandboxCost";
import { defaultEnvFiles, sandboxEnvCardInput, sandboxSetupCardInput } from "../../../../packages/kybern-client/src/sandboxes";
import type { SurfacedRequest } from "../../../../packages/kybern-client/src/surfacedRequests";
import { useGrowth, type Panel } from "../components/liquid/GrowingSurface";
import type { ApprovalDecision, ApprovalRequest, SandboxAgentsCardInput, SandboxEnvCardInput, SandboxLimitCardInput, SandboxSetupCardInput, Thread } from "../state/protocol";
import { errorText, knownThread } from "../state/runtime";
import { envCardAnswer, sandboxLimitWords, sandboxQuestion, setupCardAnswer } from "../state/sandbox";
import { takeReveal, useSummonedCard } from "../state/surfaced";
import { CheckRow } from "../ui/CheckRow";
import { HEADER_ROW, useGlass } from "../ui/glass";
import { haptics } from "../ui/haptics";
import { Details } from "../ui/Problem";
import { Button, Icon, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { ServiceTile } from "../ui/ServiceTile";
import { radius, space, useTheme } from "../ui/theme";
import { RequestCardShell, respondApproval } from "./RequestCards";
import { useSandboxEnd, type SandboxEnd } from "./Sandbox";

// ---- the parts ----

const PAD = 20;
/** Between a tall panel and the header's circles. */
const CLEAR = 16;
/** With less room than this, a title and its answers fill the panel, and a list between them has none. */
const TIGHT = 380;
/** The share of the page a panel may take. */
const MOST = 0.72;

interface Stand {
  /** Everything scrolls together. */
  tight: boolean;
  /** The agent that asks, when it isn't the thread itself. */
  owner?: Thread;
  /** Where a screen reader begins. */
  head: RefObject<View | null>;
}
/** Null on a card. */
const StandContext = createContext<Stand | null>(null);

/** Two answers side by side and of one size, the one that goes on at the end. Large text puts it on top instead of cutting them. */
function Pair({ no, yes }: { no: ReactNode; yes: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap-reverse", gap: 10 }}>
      <View style={{ flexGrow: 1, minWidth: "48%" }}>{no}</View>
      <View style={{ flexGrow: 1, minWidth: "48%" }}>{yes}</View>
    </View>
  );
}

/** Who asks, and the way there. */
function Owner({ thread }: { thread: Thread }) {
  const { colors } = useTheme();
  const title = thread.title || "Agent";
  return (
    <Tap
      label={`Open ${title}`}
      feedback="highlight"
      onPress={() => router.push({ pathname: "/thread/[id]", params: { id: thread.id } })}
      style={{ flexDirection: "row", alignItems: "center", gap: 7, alignSelf: "flex-start", marginVertical: -space.sm }}
    >
      <ProviderMark kind={thread.provider.kind} size={14} />
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {title}
      </T>
      <Icon name="chevron.right" size={10} color={colors.muted} />
    </Tap>
  );
}

/** The title, one sentence, what it is about and the answers. What it is about scrolls when a panel has too little room for it. */
function Ask({ service, title, body, children, answers }: { service: string; title: string; body: string; children?: ReactNode; answers: ReactNode }) {
  const stand = useContext(StandContext);
  const { drag } = useGrowth();
  const heading = (
    <View collapsable={false} style={{ gap: space.md }}>
      {stand?.owner && <Owner thread={stand.owner} />}
      <View ref={stand?.head} accessible style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <ServiceTile service={service} size={44} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          {/* Android grows a line less than its letters at large text sizes: this is where a "g" ends. */}
          <T variant="headline" accessibilityRole="header" style={{ paddingBottom: 4, marginBottom: -4 }}>
            {title}
          </T>
          <T variant="subhead" tone="secondary">
            {body}
          </T>
        </View>
      </View>
    </View>
  );
  if (!stand)
    return (
      <>
        {heading}
        {children}
        {answers}
      </>
    );
  if (stand.tight)
    return (
      <ScrollView keyboardShouldPersistTaps="handled" alwaysBounceVertical={false} style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ gap: PAD, padding: PAD }}>
        {heading}
        {children}
        {answers}
      </ScrollView>
    );
  return (
    <View style={{ flexShrink: 1, padding: PAD, gap: PAD }}>
      {drag ? <GestureDetector gesture={drag.title}>{heading}</GestureDetector> : heading}
      {children ? (
        <ScrollView alwaysBounceVertical={false} style={{ flexGrow: 0, flexShrink: 1, borderRadius: radius.md }}>
          {children}
        </ScrollView>
      ) : null}
      {answers}
    </View>
  );
}

function Well({ children, list = false }: { children: ReactNode; /** Rows with a height of their own. */ list?: boolean }) {
  const { tokens } = useGlass();
  return <View style={{ borderRadius: radius.md, backgroundColor: tokens.well, paddingHorizontal: 16, paddingVertical: list ? 2 : 14 }}>{children}</View>;
}

/** On the surface: as tall as it needs to be up to the header, with the grabber that folds it. */
function PanelBody({ title, owner, attend, onFold, children }: { title: string; owner?: Thread; /** The person asked for it: a screen reader goes there. */ attend: boolean; onFold: () => void; children: ReactNode }) {
  const { colors } = useTheme();
  const { fontScale } = useWindowDimensions();
  // The page itself: a window's height can include a navigation bar the page ends above.
  const { height } = useSafeAreaFrame();
  const insets = useSafeAreaInsets();
  const { drag } = useGrowth();
  const free = height - insets.top - HEADER_ROW - insets.bottom - CLEAR * 2;
  const tight = free < TIGHT * Math.max(1, fontScale);
  // A long list scrolls inside, so what was asked for stays in sight above it.
  const most = Math.max(220, tight ? free : Math.min(free, Math.max(free * MOST, TIGHT * Math.max(1, fontScale))));
  const head = useRef<View>(null);
  const stand = useMemo(() => ({ tight, owner, head }), [tight, owner]);
  useEffect(() => {
    if (!attend) AccessibilityInfo.announceForAccessibility(title);
    else if (head.current) AccessibilityInfo.sendAccessibilityEvent(head.current, "focus");
    // Once, as it appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const grabber = (
    <View collapsable={false} style={{ position: "absolute", top: 0, alignSelf: "center", zIndex: 1 }}>
      <Tap label="Hide this" hint="Goes back to the message field" feedback="none" onPress={onFold} style={{ width: 88, minHeight: 22, alignItems: "center", justifyContent: "flex-start", paddingTop: 8 }} hitSlop={{ bottom: 6 }}>
        <View style={{ width: 32, height: 4, borderRadius: 2, backgroundColor: colors.line }} />
      </Tap>
    </View>
  );
  return (
    <StandContext value={stand}>
      <View style={{ maxHeight: most }}>
        {drag ? <GestureDetector gesture={drag.grabber}>{grabber}</GestureDetector> : grabber}
        {children}
      </View>
    </StandContext>
  );
}

// ---- the questions ----

/** The answers of one question: the pressed one says it is on its way, and a failure stands above them. */
function useAnswers(approval: ApprovalRequest) {
  const [sent, setSent] = useState("");
  const [error, setError] = useState("");
  const { grow } = useGrowth();
  const answer = async (label: string, decision: ApprovalDecision) => {
    setSent(label);
    if (error) {
      grow();
      setError("");
    }
    try {
      await respondApproval(approval, decision);
      haptics.success();
    } catch (e) {
      grow();
      setError(errorText(e, "send your answer"));
      setSent("");
    }
  };
  return {
    busy: !!sent,
    failure: error ? (
      <T variant="footnote" tone="negative" accessibilityRole="alert">
        {error}
      </T>
    ) : null,
    button: (label: string, decision: ApprovalDecision, { main = false, spoken }: { main?: boolean; spoken?: string } = {}) => (
      <Button capsule role={main ? "prominent" : "tinted"} label={spoken} busy={sent === label} disabled={!!sent} onPress={() => void answer(label, decision)}>
        {label}
      </Button>
    ),
  };
}
type Answers = ReturnType<typeof useAnswers>;

const NO: ApprovalDecision = { decision: "deny" };

/** What a person ticked, by question: a panel they put away for a moment comes back as they left it. */
const ticked = new Map<string, readonly string[]>();

function EnvQuestion({ id, input, busy, failure, button }: { id: string; input: SandboxEnvCardInput } & Answers) {
  // Only the files a project normally runs with start ticked; the ticks alone say what is copied.
  const [files, setFiles] = useState<readonly string[]>(() => ticked.get(id) ?? defaultEnvFiles(input));
  const toggle = (path: string) => {
    const next = files.includes(path) ? files.filter((file) => file !== path) : [...files, path];
    ticked.set(id, next);
    setFiles(next);
  };
  return (
    <Ask
      service={input.service}
      title="Copy env files?"
      body="Agents in this sandbox can read them."
      answers={
        <View style={{ gap: 10 }}>
          {failure}
          {files.length ? (
            <Pair no={button("Don’t copy", NO)} yes={button("Copy", envCardAnswer(input, files), { main: true, spoken: `Copy to ${input.service_name}` })} />
          ) : (
            button("Don’t copy", NO, { main: true })
          )}
        </View>
      }
    >
      <Well list>
        {input.env_files.map(({ path }) => (
          <CheckRow
            key={path}
            file
            title={path}
            checked={files.includes(path)}
            disabled={busy}
            onToggle={() => toggle(path)}
          />
        ))}
      </Well>
    </Ask>
  );
}

function SetupQuestion({ input, service, failure, button }: { input: SandboxSetupCardInput; service: string } & Answers) {
  return (
    <Ask
      service={service}
      title="Use these setup steps?"
      body={`Every sandbox for ${input.project_name} runs them.`}
      answers={
        <View style={{ gap: 10 }}>
          {failure}
          <Pair no={button("Skip setup", NO)} yes={button("Use steps", setupCardAnswer(input), { main: true, spoken: "Use these steps" })} />
        </View>
      }
    >
      <Well>
        <View style={{ gap: 14 }}>
          {input.steps.map((step, i) => (
            <View key={i} style={{ gap: 2 }}>
              <T variant="label">{step.name}</T>
              <T variant="code" tone="secondary" selectable>
                {step.run}
              </T>
            </View>
          ))}
        </View>
      </Well>
    </Ask>
  );
}

/** Three answers: yes to this one, and under it a no and the yes that lasts. */
function Lasting({ failure, once, no, always }: { failure: ReactNode; once: ReactNode; no: ReactNode; always: ReactNode }) {
  return (
    <View style={{ gap: 10 }}>
      {failure}
      {once}
      <Pair no={no} yes={always} />
    </View>
  );
}

function LimitQuestion({ input, failure, button }: { input: SandboxLimitCardInput } & Answers) {
  const { title, body, raise } = sandboxLimitWords(input);
  const answers = sandboxLimitAnswers(input);
  return (
    <Ask
      service={input.service}
      title={title}
      body={body}
      answers={
        <Lasting
          failure={failure}
          once={button(answers.once, allowSandboxOnce, { main: true })}
          no={button(answers.deny, NO)}
          always={button(raise, raiseSandboxLimit(higherSandboxLimit(input.status)), { spoken: answers.raise })}
        />
      }
    />
  );
}

function AgentsQuestion({ input, failure, button }: { input: SandboxAgentsCardInput } & Answers) {
  const { once, deny, project } = SANDBOX_AGENTS_ANSWERS;
  return (
    <Ask
      service={input.service}
      title={sandboxAgentsTitle(input)}
      body={sandboxAgentsAllows(input)}
      answers={
        <Lasting
          failure={failure}
          once={button(once, { decision: "allow_once" }, { main: true })}
          no={button(deny, NO)}
          always={button("Always allow", { decision: "allow_always" }, { spoken: project })}
        />
      }
    />
  );
}

function Question({ approval }: { approval: ApprovalRequest }) {
  const answers = useAnswers(approval);
  const env = sandboxEnvCardInput(approval);
  if (env) return <EnvQuestion id={approval.id} input={env} {...answers} />;
  const setup = sandboxSetupCardInput(approval);
  // The steps are the project's, for whichever service its thread runs at.
  if (setup) return <SetupQuestion input={setup} service={knownThread(approval.thread_id)?.sandbox?.service ?? ""} {...answers} />;
  const limit = sandboxLimitCardInput(approval);
  if (limit) return <LimitQuestion input={limit} {...answers} />;
  const agents = sandboxAgentsCardInput(approval);
  return agents && <AgentsQuestion input={agents} {...answers} />;
}

/** What a question says before it is opened: on the line above the composer, and to a screen reader. */
function questionFacts(approval: ApprovalRequest): { service: string; title: string } {
  const env = sandboxEnvCardInput(approval);
  if (env) return { service: env.service, title: "Copy env files?" };
  const limit = sandboxLimitCardInput(approval);
  if (limit) return { service: limit.service, title: sandboxLimitWords(limit).title };
  const agents = sandboxAgentsCardInput(approval);
  if (agents) return { service: agents.service, title: sandboxAgentsTitle(agents) };
  return { service: knownThread(approval.thread_id)?.sandbox?.service ?? "", title: "Use these setup steps?" };
}

/** The same question on a page without a composer. */
export function SandboxQuestionCard({ approval }: { approval: ApprovalRequest }) {
  return (
    <RequestCardShell label={questionFacts(approval).title}>
      <Question approval={approval} />
    </RequestCardShell>
  );
}

// ---- the way out ----

function End({ end }: { end: SandboxEnd }) {
  const { grow } = useGrowth();
  const { tokens } = useGlass();
  const [open, setOpen] = useState(false);
  const button = (fix: SandboxEnd["yes"], main: boolean) => (
    <Button capsule role={main ? "prominent" : "tinted"} busy={fix.busy} disabled={fix.disabled} onPress={fix.onPress}>
      {fix.label}
    </Button>
  );
  return (
    <Ask
      service={end.service}
      title={end.title}
      body={end.body}
      answers={
        <View style={{ gap: space.xs, marginBottom: end.details && !open ? -space.md : 0 }}>
          <Pair no={button(end.no, false)} yes={button(end.yes, true)} />
          <Details
            text={end.details}
            center
            fill={tokens.well}
            most={200}
            onToggle={(next) => {
              grow();
              setOpen(next);
            }}
          />
        </View>
      }
    />
  );
}

// ---- which one ----

/** Panels the person put away, for as long as the app runs: a thread that is opened again doesn't bring them back up. */
const away = new Set<string>();

export interface SandboxPanel {
  /** What the composer grows into; null while there is nothing to ask, or while the person writes or put it away. */
  panel: Panel | null;
  onFold: () => void;
  /** Put away: the line above the composer that brings it back. */
  folded: { service: string; title: string; onOpen: () => void } | null;
  /** Something waits for an answer. */
  asks: boolean;
  /** Changes when the composer should take the caret. */
  focusKey: number;
}

/**
 * The panel of one thread. Its own questions come first, then the one its agents are at, then a sandbox that failed or vanished.
 * It never covers the composer while the keyboard is up, so nobody's sentence is taken from under them.
 */
export function useSandboxPanel({ thread, own, surfaced, waiting }: { thread: Thread | null | undefined; own: readonly ApprovalRequest[]; surfaced: SurfacedRequest | undefined; /** A message waits for the sandbox. */ waiting: boolean }): SandboxPanel {
  const approval = useMemo(() => (thread?.status === "archived" ? null : sandboxQuestion(own, surfaced?.approval)), [thread?.status, own, surfaced?.approval]);
  const owner = approval && approval === surfaced?.approval ? (surfaced.owner as Thread) : undefined;
  const [focusKey, setFocusKey] = useState(0);
  const [, redraw] = useState(0);
  const [attend, setAttend] = useState("");
  const writing = useKeyboardState((state) => state.isVisible);
  const put = (key: string, down: boolean) => {
    if (down) away.add(key);
    else away.delete(key);
    redraw((n) => n + 1);
  };
  const endKey = `end:${thread?.id}:${thread?.sandbox?.since}`;
  const end = useSandboxEnd(thread, waiting, () => {
    put(endKey, true);
    setFocusKey((n) => n + 1);
  });
  const key = approval ? `ask:${approval.id}` : end ? endKey : "";
  // "Review" on an agent brings its question up, also one that was put away.
  const summoned = useSummonedCard(thread?.id ?? "");
  const brought = !!owner && summoned === owner.id;
  useEffect(() => {
    if (!brought || !thread) return;
    away.delete(key);
    setAttend(key);
    takeReveal(thread.id);
    void KeyboardController.dismiss();
  }, [brought, key, thread]);
  const down = away.has(key);
  const open = !!key && !down && !writing;
  const facts = approval ? questionFacts(approval) : end;
  const title = facts?.title ?? "";
  const panel = useMemo<Panel | null>(() => {
    if (!open) return null;
    return {
      key,
      node: (
        <PanelBody title={title} owner={owner} attend={attend === key} onFold={() => put(key, true)}>
          {approval ? <Question approval={approval} /> : <End end={end!} />}
        </PanelBody>
      ),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, title, owner, attend, approval, end]);
  return {
    panel,
    onFold: () => put(key, true),
    folded:
      facts && !open
        ? {
            service: facts.service,
            title,
            onOpen: () => {
              setAttend(key);
              put(key, false);
              void KeyboardController.dismiss();
            },
          }
        : null,
    asks: !!approval,
    focusKey,
  };
}

/** Above the composer while the panel is put away: the same service and title, and the way back. */
export function SandboxPanelLine({ service, title, onOpen }: NonNullable<SandboxPanel["folded"]>) {
  const { colors } = useTheme();
  return (
    <Tap label={title} hint="Shows the answers" feedback="highlight" onPress={onOpen} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, minHeight: 48 }}>
      <ServiceTile service={service} size={22} />
      <T variant="label" numberOfLines={2} style={{ flex: 1 }}>
        {title}
      </T>
      <Icon name="chevron.up" size={13} color={colors.secondary} />
    </Tap>
  );
}
