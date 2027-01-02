// Actionable errors: the one place that turns any failure into the words a person reads. It prefers the daemon's
// `data.problem` (kind + subject); for older daemons and client-side failures it sorts the error itself (an offline
// machine, a connection that closed, a machine error code, the text of a gh, git or permission failure). Headlines never
// contain "RpcCallError", "invalid params", "not found:", exit codes or paths; the technical text is only `detail`.
import { classifyPrError } from "./prReview.ts"
import { errorMessage, problemOf } from "./problem.ts"
import { CONNECT_SUBJECT, SANDBOX_SUBJECTS } from "./types.ts"
import type { JsonValue, Problem, ProblemKind, ProviderKind } from "./types.ts"

/** What the person was doing when it failed. */
export interface ProblemContext {
  /** A verb phrase for "Couldn't …": "load pull requests", "send your message", "rename the thread". */
  action: string
  /** What a setup fix unlocks, for "Install GitHub CLI to …"; defaults to `action`. */
  goal?: string
  /** The machine the call ran on, when it isn't this one: "SatyaMas". */
  machine?: string
  /**
   * Using another machine's sign-in on `machine` (binding an account to the machine that shares sign-ins). With it, a
   * refusal an older daemon words badly (a missing scope, a bare permission or offline error) still reads as a sentence
   * naming both machines, with "Sign in on <machine> instead" (`sign_in_here`) as the fix.
   */
  borrow?: BorrowContext
}

export interface BorrowContext {
  /** The machine being set up: the one to sign in on instead. */
  machineId: string
  machine: string
  /** The machine whose sign-in it tried to use. */
  lender?: string
  provider?: ProviderKind
  instance?: string
}

/** `Problem.subject` of a failure to use another machine's sign-in; its action is `sign_in_here`. */
export const LOGIN_BORROW_SUBJECT = "login_borrow"
/** `Problem.subject` of a failed or refused step of a sign-in card (`RequestProgress.problem`). */
export const LOGIN_REQUEST_SUBJECT = "login_request"
/** "Sign in on <machine> instead": stop borrowing, sign the account in on `params.machine_id` itself. */
export const SIGN_IN_HERE_ACTION = "sign_in_here"
/** Start the MCP gateway sign-in of `params.server` (Settings → Tools, or a thread's Sign in card). */
export const MCP_SIGN_IN_ACTION = "mcp_sign_in"
/** Open Settings → Tools, at `params.server` when given. */
export const OPEN_TOOLS_ACTION = "open_tools_settings"
/** `Problem.subject` of a named Antigravity sign-in that `agy` failed for a reason other than the code. */
export const ANTIGRAVITY_LOGIN_SUBJECT = "antigravity_login"
/** `Problem.subject` of a named Antigravity sign-in during which the computer's own `agy` login changed. */
export const ANTIGRAVITY_SHARED_LOGIN_SUBJECT = "antigravity_shared_login"
/** `Problem.subject` of a send naming an upload the chat's machine doesn't have; the daemon's title names the file. */
export const ATTACHMENT_SUBJECT = "attachment"

/** `Problem.subject` of an agent with no working sign-in for sandboxes. The daemon words it and names the agent. */
export const SANDBOX_AGENT_SIGNED_OUT_SUBJECT = "sandbox_agent_signed_out"
/** `Problem.subject` of a sign-in for sandboxes that couldn't be made; the daemon words it. */
export const SANDBOX_SIGN_IN_SUBJECT = "sandbox_sign_in"
/** `Problem.subject` of a missing or refused GitHub login for sandboxes; the daemon words it. */
export const SANDBOX_GITHUB_SUBJECT = "sandbox_github"
/** Open the GitHub login for sandboxes (Settings → Sandboxes). */
export const SANDBOX_GITHUB_ACTION = "sandbox_github"
/** Open the sandbox sign-in of `params.agent` (Settings → Sandboxes). */
export const SANDBOX_SIGN_IN_ACTION = "sandbox_sign_in"
/** `Problem.subject` of a setup step that failed, in a thread's sandbox or in one that Kybern prepared; the daemon names the step. */
export const SANDBOX_SETUP_SUBJECT = "sandbox_setup"
/** Open Settings → Sandboxes. */
export const SANDBOX_SETTINGS_ACTION = "sandbox_settings"
/** `sandbox.retry` for the thread that shows the problem. */
export const SANDBOX_RETRY_ACTION = "sandbox_retry"
/** `sandbox.run_here` for the thread that shows the problem, with `params` (`leave_unsaved`) when given. */
export const SANDBOX_RUN_HERE_ACTION = "sandbox_run_here"
/** Leads to deleting sandboxes: `params.threads` has one thread of each. */
export const SANDBOX_DELETE_ACTION = "sandbox_delete"

/** Start a sign-in to Kybern Connect (`connect.sign_in`). */
export const CONNECT_SIGN_IN_ACTION = "connect_sign_in"
/** Open the settings of Kybern Connect, where computers and devices are removed. */
export const CONNECT_SETTINGS_ACTION = "connect_settings"

export interface ProblemViewAction {
  /** What the client does: `install_tool`, `sign_in`, `retry`, `open_machines`, `copy_detail`, `update`, … */
  id: string
  label: string
  params?: { [key: string]: JsonValue }
}

export interface ProblemView {
  kind: ProblemKind
  subject?: string
  /** The headline: the outcome or the fix, sentence case, no final period. */
  title: string
  /** One sentence of why or what next. */
  body: string
  action?: ProblemViewAction
  secondary?: ProblemViewAction
  /** The technical text, verbatim, for Details and Copy. */
  detail: string
  retryable: boolean
}

const TOOL_LABELS: Record<string, string> = {
  gh: "GitHub CLI",
  git: "Git",
  tailscale: "Tailscale",
  node: "Node.js",
  npm: "Node.js",
  npx: "Node.js",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  // Cursor was renamed Grok Build; older daemons still send its former names.
  cursor: "Grok Build",
  "cursor-agent": "Grok Build",
  agy: "Antigravity",
  acp: "The ACP agent",
  antigravity: "Antigravity",
  grok: "Grok Build",
  "grok-build": "Grok Build",
  pi: "Pi",
  omp: "Oh My Pi",
}

/** Why Kybern needs a tool, for the tools people meet first. */
const TOOL_WHY: Record<string, string> = {
  gh: "Kybern uses your own GitHub sign-in through the GitHub CLI (gh). Install it once and every project can use it.",
  git: "Kybern uses Git for checkpoints, commits and worktrees.",
  tailscale: "Kybern links your computers through your own Tailscale network.",
  node: "Install Node.js 20 or newer, then try again.",
}

/** One name per agent in a problem's `subject`: `grok` for Grok Build, whichever of its names a daemon sent. */
const agentTool = (subject: string | null | undefined): string | undefined =>
  subject === "cursor" || subject === "cursor-agent" || subject === "grok-build" ? "grok" : subject ?? undefined

/** Kybern needs Grok Build 2, which replaced both Cursor's CLI and xAI's first one: say which version. */
const updateTitle = (tool: string): string => (agentTool(tool) === "grok" ? "Update Grok Build to version 2" : `Update ${toolLabel(tool)}`)

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? tool
}

const retry = (label = "Try again"): ProblemViewAction => ({ id: "retry", label })
const copyDetail: ProblemViewAction = { id: "copy_detail", label: "Copy details" }

/** The words, fix and details for `error`, whatever it is. */
export function describeProblem(error: unknown, context: ProblemContext): ProblemView {
  const message = errorMessage(error)
  const problem = problemOf(error) ?? legacyProblem(error, message)
  // Sandboxes in the way of removing a project are no failure: the count is all the daemon has to add.
  const detail = problem.subject === SANDBOX_SUBJECTS.projectHasBoxes ? "" : problem.detail ?? message
  const view = copyFor(problem, message, context)
  return { kind: problem.kind, ...(problem.subject ? { subject: problem.subject } : {}), ...view, detail, retryable: problem.retryable ?? view.retryable }
}

type Copy = Pick<ProblemView, "title" | "body" | "action" | "secondary" | "retryable">

const fixOf = (action: Problem["action"]): ProblemViewAction | undefined =>
  action ? { id: action.id, label: action.label, ...(action.params ? { params: action.params as { [key: string]: JsonValue } } : {}) } : undefined

const openSandboxSettings = (label: string): ProblemViewAction => ({ id: SANDBOX_SETTINGS_ACTION, label })
const TRY_AGAIN_OR_REPORT = "Try again, and report the details if it keeps happening."

/**
 * Every sandbox subject: `[headline, help, fix]` for a daemon that sent no words of its own. Listed by what a person
 * should see first: what only they can fix, then what trying again may fix, then what passes by itself.
 */
const SANDBOX_COPY: Record<string, [string, string, ProblemViewAction?]> = {
  [SANDBOX_SUBJECTS.off]: ["Sandboxes are turned off", "Turn them on in Settings → Sandboxes, then try again.", openSandboxSettings("Open Settings")],
  [SANDBOX_SUBJECTS.notConnected]: ["Connect the sandbox service", "Connect it once in Settings → Sandboxes.", openSandboxSettings("Open Settings")],
  [SANDBOX_SUBJECTS.keyRefused]: ["The sandbox service no longer accepts Kybern's connection", "Connect it again in Settings → Sandboxes.", openSandboxSettings("Connect again")],
  [SANDBOX_SUBJECTS.keyExpired]: ["Kybern's connection to the sandbox service has expired", "Connect it again in Settings → Sandboxes.", openSandboxSettings("Connect again")],
  [SANDBOX_SUBJECTS.keyLimited]: ["Kybern needs more access at the sandbox service", "Connect it again with full access in Settings → Sandboxes.", openSandboxSettings("Connect again")],
  [SANDBOX_AGENT_SIGNED_OUT_SUBJECT]: ["Sign in for sandboxes", "Sign in once, and every sandbox uses it."],
  [SANDBOX_SIGN_IN_SUBJECT]: ["Couldn't sign in for sandboxes", TRY_AGAIN_OR_REPORT],
  [SANDBOX_SUBJECTS.monthlyLimit]: ["Sandboxes reached your monthly limit", "Try again to allow this one, or raise the limit in Settings → Sandboxes."],
  [SANDBOX_SUBJECTS.outOfCredit]: ["Your account at the sandbox service is out of credit", "Add credit there, then try again."],
  [SANDBOX_SUBJECTS.planLimit]: ["Your plan at the sandbox service doesn't allow this", "Delete a sandbox you don't need or change your plan there, then try again."],
  [SANDBOX_SUBJECTS.unsaved]: ["Some work is only in this sandbox", "It isn't saved, and would be deleted with the sandbox."],
  [SANDBOX_SUBJECTS.boxGone]: ["This sandbox no longer exists", "The conversation is kept."],
  [SANDBOX_SUBJECTS.notReady]: ["Kybern couldn't get this sandbox ready", "Try again; your messages are kept."],
  [SANDBOX_SUBJECTS.agentNotInstalled]: ["The agent couldn't be installed in this sandbox", "If it keeps failing, start a thread with another agent."],
  [SANDBOX_SUBJECTS.leftByRemoved]: ["A machine you removed left a sandbox", "It can cost money, so delete it at the service if you don't need it."],
  [SANDBOX_SUBJECTS.projectHasBoxes]: ["This project still has sandboxes", "Delete them first."],
  [SANDBOX_SUBJECTS.boxUnavailable]: ["This thread can't use that sandbox", "Start a new sandbox instead."],
  [SANDBOX_SUBJECTS.unsupported]: ["This isn't possible in a sandbox yet", "Use a thread without a sandbox for it."],
  [SANDBOX_SETUP_SUBJECT]: ["A setup step failed", "Ask the agent to finish the setup, or edit the steps."],
  [SANDBOX_GITHUB_SUBJECT]: ["Sign in to GitHub for sandboxes", "Until then, sandboxes can't push or use gh, but everything else in them works."],
  [SANDBOX_SUBJECTS.unreachable]: ["The sandbox can't be reached", "Check your connection, then try again."],
  [SANDBOX_SUBJECTS.noCapacity]: ["The sandbox service has no free sandbox right now", "Try again in a few minutes."],
  [SANDBOX_SUBJECTS.rateLimited]: ["The sandbox service is limiting requests right now", "Wait a few minutes, then try again."],
  [SANDBOX_SUBJECTS.asleep]: ["This sandbox is asleep", "Send a message to wake it."],
}
const SANDBOX_ORDER = Object.keys(SANDBOX_COPY)
/** For a subject this version hasn't heard of, which a newer daemon may send without words. */
const SANDBOX_UNKNOWN: (typeof SANDBOX_COPY)[string] = ["Something went wrong with this sandbox", TRY_AGAIN_OR_REPORT]
/** A sandbox's problem: its subject is never a name to show. */
const aboutSandbox = (problem: Problem): boolean => problem.subject !== undefined && (Object.hasOwn(SANDBOX_COPY, problem.subject) || /^sandbox(_|$)/.test(problem.subject))

/** The daemon knows the service, the agent and what it takes, so its words and its fixes are used as they are. */
function sandboxCopy(problem: Problem): Copy | null {
  if (!aboutSandbox(problem)) return null
  const known = SANDBOX_COPY[problem.subject!] ?? SANDBOX_UNKNOWN
  // Without the daemon's own headline, its fix belongs to words that nobody sees.
  const action = fixOf(problem.action) ?? (problem.title ? undefined : known[2])
  return {
    title: problem.title ?? known[0],
    body: plainSentence(problem.hint ?? "") ?? known[1],
    ...(action ? { action } : {}),
    secondary: fixOf(problem.secondary) ?? copyDetail,
    retryable: problem.kind !== "invalid_input",
  }
}

/** The words for `ThreadSandbox.problem`, `SandboxServiceInfo.problem` and `SandboxPrepared.problem`. */
export function describeSandboxProblem(problem: Problem): ProblemView {
  return describeProblem({ message: problem.detail ?? "", data: { problem } }, { action: "start the sandbox" })
}

/**
 * What a thread whose sandbox failed or vanished offers, in this order: the fix of its problem if there is one, Try again,
 * and always Run on this computer. Nothing else moves a thread out of its sandbox.
 */
export function sandboxFixes(problem: Problem | null | undefined): ProblemViewAction[] {
  const offered = [fixOf(problem?.action), fixOf(problem?.secondary)].filter((action) => action !== undefined)
  const own = (id: string, label: string) => offered.find((action) => action.id === id) ?? { id, label }
  const [again, here] = [own(SANDBOX_RETRY_ACTION, "Try again"), own(SANDBOX_RUN_HERE_ACTION, "Run on this computer")]
  return [...offered.filter((action) => action.id !== again.id && action.id !== here.id), again, here]
}

/** Of several sandbox problems at once, the one to show: what the person can fix comes before what passes by itself. */
export function mainSandboxProblem(problems: readonly (Problem | null | undefined)[]): Problem | undefined {
  const rank = (problem: Problem): number => {
    const at = SANDBOX_ORDER.indexOf(problem.subject ?? "")
    return at < 0 ? SANDBOX_ORDER.length : at
  }
  return problems.filter((problem) => problem != null).reduce<Problem | undefined>((first, next) => (first && rank(first) <= rank(next) ? first : next), undefined)
}

/** What goes on while Kybern Connect doesn't. */
const CONNECT_SAFE = "Your threads keep running, and your devices still connect on the same network."

/** When the day's limit starts over, by this device's clock: what the daemon said, else the next 00:00 UTC. */
function startsAgain(problem: Problem): string {
  const said = (problem.action?.params as { at?: unknown } | undefined)?.at
  const at = typeof said === "string" ? Date.parse(said) : Number.NaN
  const day = 86_400_000
  const time = Number.isNaN(at) ? (Math.floor(Date.now() / day) + 1) * day : at
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(time)
}

/** Kybern Connect: everything with a kind of its own, and the daemon's words for the rest. */
function connectCopy(problem: Problem, context: ProblemContext): Copy | null {
  const settings: ProblemViewAction = { id: CONNECT_SETTINGS_ACTION, label: "Open Settings" }
  const signIn: ProblemViewAction = { id: CONNECT_SIGN_IN_ACTION, label: "Sign in" }
  const params = problem.action?.params as { code?: unknown; name?: unknown } | undefined
  switch (problem.kind) {
    case "connect_offline":
      return { title: "Kybern Connect can't be reached", body: "Check your connection. Kybern keeps trying, and your threads keep running.", action: retry(), retryable: true }
    case "connect_person_limit":
      return { title: "You've reached today's limit of Kybern Connect", body: `It starts again at ${startsAgain(problem)}. ${CONNECT_SAFE}`, action: retry(), retryable: true }
    case "connect_service_limit":
      return { title: "Kybern Connect is full for today", body: `It starts again at ${startsAgain(problem)}. ${CONNECT_SAFE}`, action: retry(), retryable: true }
    case "connect_relay_off":
      return { title: "Kybern Connect is paused for everyone", body: `Try again later. ${CONNECT_SAFE}`, action: retry(), retryable: true }
    case "file_too_big":
      return { title: "This file is too big for Kybern Connect", body: "It carries files up to 25 MB. Open it on the computer itself, or from the same network.", retryable: false }
    case "connect_too_many_machines":
      return { title: "Your account has no room for another computer", body: "Open Kybern on a computer that's signed in and remove one in Settings → Machines. Then sign in again.", action: retry(), retryable: true }
    case "sign_in_expired":
      return { title: "The sign-in took too long", body: "Nothing changed. Sign in again to get a new link.", action: signIn, retryable: true }
    case "waiting_for_approval":
      return {
        title: "Allow this device on one of your computers",
        body: typeof params?.code === "string" && /^\d{4}$/.test(params.code) ? `Open Kybern there and check that it shows ${params.code}.` : "Open Kybern there and check that it shows the same code.",
        retryable: true,
      }
    case "machine_key_changed": {
      const name = context.machine ?? (typeof params?.name === "string" && params.name ? params.name : undefined)
      return {
        title: `${name ?? "This computer"} doesn't have the key Kybern knows it by`,
        body: `Kybern won't connect to it. If you set ${name ?? "it"} up again, remove it from Kybern Connect, then sign in on it.`,
        action: settings,
        secondary: copyDetail,
        retryable: false,
      }
    }
    case "connect_removed":
      return {
        title: `${context.machine ?? "This computer"} was removed from Kybern Connect`,
        body: "Your threads are still on it. Sign in again to reach it from anywhere.",
        action: signIn,
        retryable: true,
      }
    default: {
      if (problem.subject !== CONNECT_SUBJECT) return null
      const action = fixOf(problem.action) ?? (problem.kind === "signed_out" ? signIn : problem.retryable ? retry() : undefined)
      return {
        title: problem.title ?? `Couldn't ${context.action}`,
        body: plainSentence(problem.hint ?? "") ?? TRY_AGAIN_OR_REPORT,
        ...(action ? { action } : {}),
        secondary: copyDetail,
        retryable: problem.retryable ?? true,
      }
    }
  }
}

function copyFor(problem: Problem, message: string, context: ProblemContext): Copy {
  const where = context.machine ?? "this computer"
  const goal = context.goal ?? context.action
  const plain = plainSentence(message)
  const subject = problem.subject
  // A phone's problem: the daemon knows the phone and why, so its words are used as they are.
  if (subject?.startsWith("phone_") && problem.title)
    return { title: problem.title, body: plainSentence(problem.hint ?? "") ?? TRY_AGAIN_OR_REPORT, action: fixOf(problem.action) ?? retry(), secondary: copyDetail, retryable: true }
  if (subject === LOGIN_BORROW_SUBJECT) return borrowCopy(problem, plain, context)
  if (context.borrow) {
    const legacy = legacyBorrowCopy(problem, message, context.borrow)
    if (legacy) return legacy
  }
  // A repository another machine added to a group, which this machine couldn't clone: the daemon words it,
  // since only it knows the repository, its host and why.
  if (subject === "group_member")
    return {
      title: problem.title ?? "Couldn't add a repository to this group",
      body: plainSentence(problem.hint ?? "") ?? "Try again. If it keeps happening, copy the details and report them.",
      // "Copy it (850 MB)" carries `copy_large`; otherwise Try again.
      action: problem.action?.id === "retry" ? { id: "retry", label: problem.action.label, ...(problem.action.params ? { params: problem.action.params as { [key: string]: JsonValue } } : {}) } : retry("Try again"),
      secondary: copyDetail,
      retryable: true,
    }
  // A sign-in card's attempt (`kybern_request_login`): the daemon words it, since only it saw the CLI.
  if (subject === LOGIN_REQUEST_SUBJECT)
    return {
      title: problem.title ?? `Couldn't ${context.action}`,
      body: plainSentence(problem.hint ?? "") ?? plain ?? "Try again, or sign in from a terminal.",
      ...(problem.action?.id === "retry" ? { action: retry(problem.action.label) } : {}),
      ...(problem.detail ? { secondary: copyDetail } : {}),
      retryable: true,
    }
  if (subject === ANTIGRAVITY_LOGIN_SUBJECT)
    return {
      title: problem.title ?? "Antigravity couldn't finish signing in",
      body: plainSentence(problem.hint ?? "") ?? "Open the sign-in page again and paste the new code. Each code works only with the newest link.",
      secondary: copyDetail,
      retryable: true,
    }
  // `agy` may have stored the new sign-in over the computer's own: the account isn't added, and the person checks theirs.
  if (subject === ANTIGRAVITY_SHARED_LOGIN_SUBJECT)
    return {
      title: problem.title ?? `Antigravity may have replaced ${where}'s own sign-in`,
      body: plainSentence(problem.hint ?? "") ?? `Kybern didn't add the account. Run agy in a terminal on ${where} and sign your own account back in if it changed.`,
      secondary: copyDetail,
      retryable: false,
    }
  const sandbox = sandboxCopy(problem)
  if (sandbox) return sandbox
  const connect = connectCopy(problem, context)
  if (connect) return connect
  switch (problem.kind) {
    case "tool_missing": {
      if (!subject) {
        const body = plainSentence(problem.hint ?? "") ?? plain ?? `A program Kybern needs isn't installed on ${where}. Install it, then try again.`
        return { title: problem.title ?? `Couldn't ${context.action}`, body, secondary: retry("Check again"), retryable: true }
      }
      const label = toolLabel(subject)
      const why = TOOL_WHY[subject] ?? `${label} isn't installed on ${where}, or Kybern can't find it.`
      return {
        title: `Install ${label} to ${goal}`,
        body: context.machine && TOOL_WHY[subject] ? `${label} isn't installed on ${context.machine}. ${why}` : why,
        action: { id: "install_tool", label: `Install ${label}`, params: { tool: subject } },
        secondary: retry("Check again"),
        retryable: true,
      }
    }
    case "signed_out":
      if (subject === "gh")
        return {
          title: `Sign in to GitHub to ${goal}`,
          body: "The GitHub CLI (gh) is installed but isn’t signed in. Kybern uses your own GitHub sign-in through it.",
          action: { id: "sign_in", label: "Sign in to GitHub", params: { provider: "gh" } },
          secondary: retry("Check again"),
          retryable: true,
        }
      return {
        title: subject ? `${toolLabel(subject)} is signed out` : `Sign in to ${goal}`,
        body: plain ?? "Sign in, then try again.",
        action: { id: "sign_in", label: "Sign in", params: subject ? { provider: subject } : {} },
        secondary: retry(),
        retryable: true,
      }
    case "permission":
      if (subject === "gh")
        return { title: "GitHub refused access", body: "The signed-in GitHub account can’t see or change this repository. Check its access on GitHub, then try again.", secondary: retry(), retryable: true }
      return { title: `Kybern isn't allowed to ${context.action}`, body: plain ?? `${capitalize(where)} refused access. Check the permissions, then try again.`, action: retry(), secondary: copyDetail, retryable: true }
    case "offline": {
      const machine = subject ?? context.machine
      return {
        title: machine ? `${machine} is offline` : `Can't reach Kybern to ${context.action}`,
        body: machine ? "Kybern keeps trying. Make sure that computer is awake and online." : "Check the connection. Kybern keeps trying.",
        action: retry(),
        secondary: { id: "open_machines", label: "Machine settings" },
        retryable: true,
      }
    }
    case "conflict":
      // `/clear` while the thread works: the daemon's words name what to stop.
      if (subject === "turn_running" || subject === "background_work")
        return { title: problem.title ?? "Stop the current turn first", body: plainSentence(problem.hint ?? "") ?? "Then try again.", retryable: false }
      if (subject === "busy")
        return { title: `Couldn't ${context.action}`, body: "Kybern is busy with other work. Try again in a moment.", action: retry(), retryable: true }
      // A send that waited for its agent's update, which failed or ran too long: the daemon names the agent.
      if (subject === "harness_update")
        return { title: problem.title ?? "The agent is still updating", body: plainSentence(problem.hint ?? "") ?? "Try sending again in a few minutes.", action: retry(), retryable: true }
      return { title: `Couldn't ${context.action}`, body: plain ?? "Something changed at the same time. Refresh, then try again.", action: retry(), retryable: true }
    case "invalid_input":
      // A send or settings change aimed at the thread that records another machine's tool calls: the daemon names it.
      if (subject === "inbound_thread")
        return { title: problem.title ?? "This thread only records tool calls", body: plainSentence(problem.hint ?? "") ?? "Message the thread that made the calls instead.", retryable: false }
      return { title: `Couldn't ${context.action}`, body: plain ?? "Kybern didn't accept that. Check what you entered, then try again.", secondary: copyDetail, retryable: false }
    case "not_found":
      // "clipboard.png didn't upload to fedora": the draft's machine changed after the upload, or the upload failed.
      if (subject === ATTACHMENT_SUBJECT) return { title: `${problem.title ?? "An attachment didn't upload"}${context.machine ? ` to ${context.machine}` : ""}`, body: plainSentence(problem.hint ?? "") ?? "Attach it again.", secondary: copyDetail, retryable: false }
      if (subject === "github_remote") return { title: "This project isn’t on GitHub", body: "Add a GitHub remote to this repository, then try again.", secondary: retry(), retryable: true }
      if (subject === "gh") return { title: "GitHub couldn’t find this", body: "Check that origin points at GitHub and that the signed-in account can see the repository, then try again.", secondary: retry(), retryable: true }
      return { title: `Couldn't ${context.action}`, body: notFoundBody(subject, plain), action: retry("Refresh"), retryable: false }
    case "update_needed":
      if (subject && AGENT_TOOLS.has(agentTool(subject)!))
        return {
          title: updateTitle(subject),
          body: `The ${toolLabel(subject)} installed on ${where} is older than Kybern needs. Update it, then try again.`,
          action: { id: "update_agent", label: `Update ${toolLabel(subject)}`, params: { provider: subject } },
          secondary: retry("Check again"),
          retryable: true,
        }
      return { title: `Update Kybern to ${goal}`, body: plain ?? `This needs a newer Kybern on ${where}.`, action: { id: "update", label: "Update" }, retryable: false }
    // The MCP gateway (Settings → Tools). `subject` is the server, or the machine for `machine_offline`.
    case "mcp_sign_in_required": {
      const server = subject ?? "this server"
      const on = context.machine ? ` on ${context.machine}` : ""
      return {
        title: `Sign in to ${server}${on}`,
        body: plainSentence(problem.hint ?? "") ?? "Kybern keeps this sign-in for your agents, so they never see it. Sign in, then try again.",
        action: { id: MCP_SIGN_IN_ACTION, label: "Sign in", params: subject ? { server: subject } : {} },
        secondary: retry("Check again"),
        retryable: true,
      }
    }
    case "mcp_server_failed":
      return {
        title: subject ? `${subject} isn't working` : "An MCP server isn't working",
        body: plainSentence(problem.hint ?? "") ?? "Check its command or address in Settings → Tools, then try again.",
        action: { id: OPEN_TOOLS_ACTION, label: "Open Settings", params: subject ? { server: subject } : {} },
        secondary: retry(),
        retryable: true,
      }
    case "mcp_missing_variable":
      return {
        title: subject ? `${subject} needs a variable that isn't set` : "An MCP server needs a variable that isn't set",
        body: plainSentence(problem.hint ?? "") ?? `Set it where Kybern runs on ${where}, or enter the value in Settings → Tools. New sessions get the server then.`,
        action: { id: OPEN_TOOLS_ACTION, label: "Open Settings", params: subject ? { server: subject } : {} },
        secondary: copyDetail,
        retryable: false,
      }
    case "mcp_upstream_redirect":
      return {
        title: subject ? `${subject} sent Kybern somewhere else` : "An MCP server sent Kybern somewhere else",
        body: "Kybern never follows a redirect with your sign-in. Check the server's address in Settings → Tools.",
        action: { id: OPEN_TOOLS_ACTION, label: "Open Settings", params: subject ? { server: subject } : {} },
        secondary: copyDetail,
        retryable: false,
      }
    case "machine_offline": {
      const machine = subject ?? context.machine
      return {
        title: machine ? `${machine} is offline` : "That computer is offline",
        body: plainSentence(problem.hint ?? "") ?? "Wake it, or use a server on another machine in this thread.",
        action: retry(),
        secondary: { id: "open_machines", label: "Machine settings" },
        retryable: true,
      }
    }
    case "internal":
    default:
      return {
        title: `Couldn't ${context.action}`,
        body: plain ?? "Try again. If it keeps happening, copy the details and report them.",
        action: retry(),
        secondary: copyDetail,
        retryable: true,
      }
  }
}

const signInHere = (borrow: Pick<BorrowContext, "machineId" | "machine" | "provider" | "instance">): ProblemViewAction => ({
  id: SIGN_IN_HERE_ACTION,
  label: `Sign in on ${borrow.machine} instead`,
  params: { machine_id: borrow.machineId, ...(borrow.provider ? { provider: borrow.provider } : {}), ...(borrow.instance ? { instance: borrow.instance } : {}) },
})

/** A daemon's `login_borrow` problem: its sentence, and "Sign in on <machine> instead" as the fix. */
function borrowCopy(problem: Problem, plain: string | null, context: ProblemContext): Copy {
  const daemonAction = problem.action?.id === SIGN_IN_HERE_ACTION ? problem.action : undefined
  const params = (daemonAction?.params ?? {}) as { [key: string]: JsonValue }
  const action: ProblemViewAction | undefined = daemonAction
    ? { id: SIGN_IN_HERE_ACTION, label: daemonAction.label, params: { ...params, ...(context.borrow && !params.machine_id ? { machine_id: context.borrow.machineId } : {}) } }
    : context.borrow
      ? signInHere(context.borrow)
      : undefined
  const secondary = problem.secondary?.id === "retry" ? retry(problem.secondary.label) : copyDetail
  return {
    title: problem.title ?? `Couldn't ${context.action}`,
    body: plainSentence(problem.hint ?? "") ?? plain ?? "Sign in on this machine instead, or try again.",
    ...(action ? { action } : {}),
    secondary,
    retryable: true,
  }
}

/** An older daemon's refusal while using another machine's sign-in, in words that name both machines. */
function legacyBorrowCopy(problem: Problem, message: string, borrow: BorrowContext): Copy | null {
  const lender = borrow.lender ?? "That machine"
  const title = borrow.lender ? `Couldn't use ${borrow.lender}'s sign-in` : "Couldn't use the shared sign-in"
  const detail = problem.detail ?? message
  const action = signInHere(borrow)
  if (/missing scope: (access|accounts):write/i.test(detail))
    return { title, body: `${borrow.machine} needs a newer Kybern to use another machine's sign-ins. Update Kybern on ${borrow.machine} and try again, or sign in on ${borrow.machine} instead.`, action, secondary: copyDetail, retryable: true }
  if (problem.kind === "permission")
    return { title, body: `${lender} doesn't let other machines use its sign-ins. Choose Share this machine’s sign-ins for ${borrow.lender ?? "it"} in Settings → Accounts, or sign in on ${borrow.machine} instead.`, action, secondary: copyDetail, retryable: true }
  if (problem.kind === "offline")
    return { title, body: `${lender} is offline. Bring it online and try again, or sign in on ${borrow.machine} instead.`, action, secondary: retry(), retryable: true }
  if (problem.kind === "update_needed")
    return { title, body: `${lender} needs a newer Kybern to share its sign-ins. Update it, or sign in on ${borrow.machine} instead.`, action, secondary: copyDetail, retryable: false }
  return null
}

function notFoundBody(subject: string | undefined, plain: string | null): string {
  if (subject === "terminal") return "This terminal has closed. Open a new one."
  if (subject === "thread") return "This thread was deleted or moved. Refresh, then try again."
  if (subject === "project") return "This project was removed or moved. Refresh, then try again."
  return plain ?? "It may have been deleted or moved. Refresh, then try again."
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * `text` when it already reads as one or two plain sentences a person can act on, else `null`. Wire jargon, class
 * names, exit codes, OS error numbers, stack frames and file paths are technical: they belong in Details.
 */
export function plainSentence(text: string): string | null {
  const t = text.trim()
  if (!t || t.length > 240 || t.includes("\n") || !/\s/.test(t)) return null
  if (/RpcCallError|invalid params|^not found:|method not found|missing scope|os error \d|exit (code|status)|errno|EPERM|EACCES|ENOENT|panicked|\bat .+:\d+:\d+|^\w*Error:|^run \S+:|^\S+ \S+.*failed:|program not found|\(code -?\d+\)|^[a-z_]+\.[a-z_.]+:/i.test(t)) return null
  if (/[A-Za-z]:\\|\\\\\?\\|(^|[\s"'(])\/(Users|home|usr|tmp|var|opt|private|etc)\//.test(t)) return null
  return /[.!?]$/.test(t) ? t : `${t}.`
}

/** The problem an error from an older daemon, or from the client itself, most likely is. */
function legacyProblem(error: unknown, message: string): Problem {
  const name = error && typeof error === "object" ? (error as { name?: unknown }).name : undefined
  if (name === "OfflineError" || name === "ConnectionClosedError") {
    // An `OfflineError` from the machine set says whose it is: "SatyaMas is offline. Try again when it reconnects."
    const machine = name === "OfflineError" ? /^(.+?) is offline\b/i.exec(message)?.[1] : undefined;
    return { kind: "offline", ...(machine && machine.length <= 64 && machine !== "This machine" ? { subject: machine } : {}), detail: message, retryable: true };
  }
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined
  if (typeof code === "string") {
    const machine = machineProblem(code, message)
    if (machine) return machine
  }
  const text = textProblem(message)
  if (text) return text
  if (typeof code === "number") return { kind: kindForCode(code), detail: message, retryable: true }
  return { kind: "internal", detail: message, retryable: true }
}

/** A `MachineError` code from the machine set (`machines.ts`). */
function machineProblem(code: string, detail: string): Problem | null {
  switch (code) {
    case "unreachable":
    case "no_route":
    case "refresh_failed":
      return { kind: "offline", detail, retryable: true }
    case "identity_mismatch":
    case "unpinned":
    case "insecure_route":
      return { kind: "permission", subject: "machine", detail, retryable: false }
    case "unpaired":
      return { kind: "signed_out", subject: "machine", detail, retryable: true }
    case "clock":
      return { kind: "internal", subject: "clock", detail, retryable: true }
    default:
      return null
  }
}

/** Sorts the text older daemons sent, most specific first. */
function textProblem(text: string): Problem | null {
  const detail = text
  const prClass = classifyPrError(text)
  if (/(^|\b)gh\b|GitHub CLI/.test(text) && prClass === "gh-missing") return { kind: "tool_missing", subject: "gh", detail, retryable: true }
  if (prClass === "gh-auth") return { kind: "signed_out", subject: "gh", detail, retryable: true }
  const spawn = /(?:^|: )run ([\w.-]+)(?:: (?:program not found|No such file or directory)|$)/im.exec(text) ?? /([\w.-]+): (?:program not found|command not found)/i.exec(text)
  if (spawn) return { kind: "tool_missing", subject: shortTool(spawn[1]), detail, retryable: true }
  if (/isn['’]t installed or isn['’]t on PATH/i.test(text)) {
    const tool = /^(\S+) isn['’]t installed/i.exec(text)?.[1]
    return { kind: "tool_missing", ...(tool && !tool.includes(" ") ? { subject: shortTool(tool) } : {}), detail, retryable: true }
  }
  const named = /\b(Tailscale|Git|Node\.js|GitHub CLI) (?:is not|isn['’]t) installed/i.exec(text)
  if (named) {
    const tool = { tailscale: "tailscale", git: "git", "node.js": "node", "github cli": "gh" }[named[1].toLowerCase()]
    return { kind: "tool_missing", ...(tool ? { subject: tool } : {}), detail, retryable: true }
  }
  if (/comes with Node\.js|Install Node\.js/i.test(text)) return { kind: "tool_missing", subject: "node", detail, retryable: true }
  if (/EPERM|EACCES|operation not permitted|permission denied|Access is denied|os error 5\b/i.test(text)) return { kind: "permission", detail, retryable: true }
  if (/\bis offline\b|\bis paused\b|Network request failed|Connection (timed out|closed|refused)/i.test(text)) {
    const machine = /^(.+?) is (?:offline|paused)\b/i.exec(text)?.[1]
    return { kind: "offline", ...(machine && machine.length <= 64 ? { subject: machine } : {}), detail, retryable: true }
  }
  const notFound = /^not found: (\w+)/i.exec(text)
  if (notFound) return { kind: "not_found", subject: notFound[1], detail, retryable: false }
  if (/^too many (concurrent requests|calls in flight)/i.test(text)) return { kind: "conflict", subject: "busy", detail, retryable: true }
  if (/^invalid params:/i.test(text)) return { kind: "invalid_input", detail, retryable: false }
  if (/^method not found:/i.test(text)) return { kind: "update_needed", detail, retryable: false }
  return null
}

function shortTool(program: string): string {
  return program.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "")
}

/** The kind an error with only a JSON-RPC code most likely is (the daemon's `ProblemKind::for_code`). */
function kindForCode(code: number): ProblemKind {
  switch (code) {
    case -32700:
    case -32600:
    case -32602:
      return "invalid_input"
    case -32601:
      return "update_needed"
    case -32001:
    case -32002:
      return "permission"
    case -32003:
      return "not_found"
    case -32004:
    case -32012:
    case -32014:
      return "conflict"
    default:
      return "internal"
  }
}

/** What a failed turn knows about itself: the harness's own text and, when the daemon could tell, what it means. */
export interface TurnFailure {
  error: string
  problem?: Problem | null
}

export interface TurnFailureContext {
  /** The agent that ran the turn, named in the headline. */
  provider: ProviderKind
  /** Which of its accounts ran it, so Sign in signs that account in again. */
  instance?: string
  /** The machine the agent ran on, when it isn't this one: "SatyaMas". */
  machine?: string
  /** A phone: it can't run a fix, so the words say what to do on `machine` and no buttons are offered. */
  phone?: boolean
  /** The agent ran in a sandbox: it has the sandboxes' one sign-in, no other account, and Kybern installs it there. */
  sandbox?: boolean
}

const PROVIDER_TOOLS: Record<ProviderKind, string> = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  pi: "pi",
  omp: "omp",
  cursor: "grok",
  antigravity: "antigravity",
  "grok-build": "grok",
  acp: "acp",
}

const AGENT_TOOLS: ReadonlySet<string> = new Set(Object.values(PROVIDER_TOOLS).filter((tool) => tool !== "acp"))

/** The short tool name the daemon uses as a problem's `subject` for this agent (`claude`, `codex`, ...). */
export const providerTool = (provider: ProviderKind): string => PROVIDER_TOOLS[provider] ?? provider

/**
 * The words and buttons for a failed turn, or `null` when Kybern could not tell what failed (the harness's own text is then
 * all there is). A signed-out agent says so and offers Sign in; a usage limit and a lost connection name the agent. Everything
 * else is `describeProblem`'s copy for "send your message". The body only tells the person what to do next: Kybern does not
 * send the message again by itself.
 */
/** A failure of the agent itself in a sandbox: what this computer's accounts and installs would fix doesn't apply there. */
function sandboxTurnFailure(problem: Problem, tool: string, label: string, context: TurnFailureContext, phone: boolean): Omit<ProblemView, "kind" | "subject" | "detail" | "retryable"> | null {
  if (problem.kind === "signed_out" && agentTool(problem.subject) === tool)
    return {
      title: `${label} is signed out in sandboxes`,
      body: phone ? "Sign in on your computer, then send your message again." : "Sign in, then send your message again.",
      ...(phone ? {} : { action: { id: SANDBOX_SIGN_IN_ACTION, label: "Sign in", params: { agent: context.provider } } }),
    }
  if (problem.kind === "permission" && problem.subject === "rate_limit") {
    const reset = problem.hint ? /^Your limit resets [^.]+\./.exec(problem.hint)?.[0] : undefined
    const hint = "Wait for the limit to reset, or choose another model, then send your message again."
    return { title: `${label} reached its usage limit`, body: reset ? `${reset} ${hint}` : hint }
  }
  if (problem.kind === "update_needed" && agentTool(problem.subject) === tool)
    return { title: `${label} in the sandbox is older than Kybern needs`, body: "Send your message again. If it keeps happening, copy the details and report them.", action: retry("Send again"), secondary: copyDetail }
  if (problem.kind === "offline" && problem.subject === "network")
    return { title: `${label} couldn't be reached from the sandbox`, body: "Send your message again in a moment.", action: retry("Send again") }
  return null
}

export function describeTurnFailure(failure: TurnFailure, context: TurnFailureContext): ProblemView | null {
  const view = turnFailureView(failure, context)
  if (!view || !context.phone) return view
  // A phone runs no fix: the words name the computer and there are no buttons.
  const { action: _action, secondary: _secondary, ...words } = view
  return words
}

function turnFailureView(failure: TurnFailure, given: TurnFailureContext): ProblemView | null {
  // Nothing on the machine that keeps the thread stops an agent in a sandbox, or fixes it.
  const { machine: _home, ...boxed } = given
  const context: TurnFailureContext = given.sandbox ? boxed : given
  const problem = failure.problem
  if (!problem) return null
  const tool = providerTool(context.provider)
  const label = toolLabel(tool)
  const detail = problem.detail ?? failure.error
  const view = (copy: Omit<ProblemView, "kind" | "subject" | "detail" | "retryable"> & { retryable?: boolean }): ProblemView => ({
    kind: problem.kind,
    ...(problem.subject ? { subject: problem.subject } : {}),
    detail,
    retryable: problem.retryable ?? true,
    ...copy,
  })
  const where = context.machine ? ` on ${context.machine}` : ""
  const there = context.machine ?? "your computer"
  const phone = context.phone === true
  const account = { provider: context.provider === "grok-build" ? context.provider : tool, ...(context.instance ? { instance: context.instance } : {}) }
  // An ACP agent is one of many behind one harness: the daemon words its problems with the agent's own name.
  if (tool === "acp" && problem.title) {
    const fix = problem.action ? { id: problem.action.id, label: problem.action.label, ...(problem.action.params ? { params: problem.action.params as { [key: string]: JsonValue } } : {}) } : retry()
    return view({ title: problem.title, body: plainSentence(problem.hint ?? "") ?? "Send your message again.", action: phone ? undefined : fix, secondary: copyDetail })
  }
  // The agent runs in a sandbox: what stopped it there is the sandbox's, and so is the sign-in to fix.
  const sandbox = sandboxCopy(problem)
  if (sandbox) return view(sandbox)
  if (context.sandbox) {
    const boxed = sandboxTurnFailure(problem, tool, label, context, phone)
    if (boxed) return view(boxed)
  }
  if (problem.kind === "signed_out" && agentTool(problem.subject) === tool) {
    return view({
      title: `${label} is signed out${where}`,
      body: phone ? `Sign in on ${there}, then send your message again.` : "Sign in, then send your message again.",
      action: { id: "sign_in", label: "Sign in", params: account },
      secondary: { id: "use_another_account", label: "Use another account", params: { provider: tool } },
    })
  }
  if (problem.kind === "permission" && problem.subject === "rate_limit") {
    const reset = problem.hint ? /^Your limit resets [^.]+\./.exec(problem.hint)?.[0] : undefined
    const actionHint = phone
      ? `Wait for the limit to reset, or switch accounts on ${there}, then send your message again.`
      : "Wait for the limit to reset, or use another account or model, then send your message again."
    return view({
      title: `${label} reached its usage limit`,
      body: reset ? `${reset} ${actionHint}` : actionHint,
      action: { id: "use_another_account", label: "Use another account", params: { provider: tool } },
    })
  }
  if (problem.kind === "offline" && problem.subject === "network") {
    return view({
      title: `Couldn't reach ${label}${where}`,
      body: phone ? `Check the connection on ${there}, then send your message again.` : "Check the connection, then send your message again.",
      action: retry(),
    })
  }
  if (problem.kind === "update_needed" && agentTool(problem.subject) === tool) {
    return view({
      title: updateTitle(tool),
      body: `The installed ${label} is older than Kybern needs. Update it${phone ? ` on ${there}` : ""}, then send your message again.`,
      action: { id: "update_agent", label: `Update ${label}`, params: { provider: tool } },
      secondary: retry("Check again"),
    })
  }
  if (problem.kind === "not_found" && agentTool(problem.subject) === tool) {
    return view({
      title: `${label} couldn't use this model`,
      body: "Choose another model, then send your message again.",
      action: { id: "choose_model", label: "Choose another model", params: { provider: tool } },
      retryable: false,
    })
  }
  const generic = describeProblem({ message: failure.error, data: { problem } }, { action: "send your message", ...(context.machine ? { machine: context.machine } : {}) })
  // A harness's own failure text is technical: the headline says what happened, the text stays in Details.
  return generic.kind === "internal" ? { ...generic, title: `${label} stopped before it could answer`, body: "Send your message again. If it keeps happening, copy the details and report them." } : generic
}
