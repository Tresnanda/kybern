// What a Problem's buttons do. `describeProblem` names an action by id (`packages/kybern-client/src/problems.ts`); this table maps each id
// onto a flow GPUIX already has, so a button never invents a new one. An id that isn't here, or that cannot run with the context it was
// given (no `retry` to call, no detail to copy), renders no button. The heavy flows load on the click, so importing the table is free.
import type { ProblemViewAction } from '../../../../packages/kybern-client/src/problems.ts'
import type { ProviderKind, Thread } from '../../../../packages/kybern-client/src/types.ts'
import type { ProblemButton } from '../kit/Problem.tsx'
import { writeClipboardText } from '../platform/os.ts'
import type { SandboxSheet } from '../sandboxes/store.ts'
import { agentPlan, installPlan, providerOf } from './install.ts'

/** What the surface that shows a problem knows about it. */
export interface ActionContext {
  /** The project whose machine the fix runs on; absent means this computer. */
  projectId?: string
  /** The machine the fix runs on, where neither a project nor a thread says it. */
  machineId?: string
  /** The thread it is about, for a fix on the machine that thread belongs to. */
  threadId?: string
  /** Does the thing again (a refresh, a resend). Without it `retry` renders no button. */
  retry?: () => void
  /** Opens the composer's model picker. Without it `choose_model` renders no button. */
  chooseModel?: () => void
  /** The thread whose sandbox the problem is about, for the ways on after a failure. */
  thread?: Thread
  /** The technical text `copy_details` copies. Without it that action renders no button. */
  detail?: string
  /** Runs when a fix that opened a terminal closes, to check again. Defaults to `retry`. */
  done?: () => void
}

export interface ProblemActionHandler {
  /** Whether this action can run with `context`; `false` renders no button. */
  available(action: ProblemViewAction, context: ActionContext): boolean
  run(action: ProblemViewAction, context: ActionContext): void
}

const text = (action: ProblemViewAction, key: string): string | undefined => {
  const value = action.params?.[key]
  return typeof value === 'string' && value ? value : undefined
}
const done = (context: ActionContext) => context.done ?? context.retry ?? (() => {})

/** The fix would run on a computer that can't be reached: say so, since the terminal can't open. */
async function unreachable() {
  const { toast } = await import('../shell/toasts.tsx')
  toast.problem('That computer is offline', { tone: 'neutral', icon: 'offline', description: 'Try again when it is back.' })
}

const installTool: ProblemActionHandler = {
  available: (action) => {
    // Whether Kybern knows any way to install it; which way (a command here, a page for a remote machine) is decided when it runs.
    const tool = text(action, 'tool')
    return !!tool && installPlan(tool, true) !== null
  },
  run: (action, context) => {
    const tool = text(action, 'tool')
    if (!tool) return
    const projectId = context.projectId ?? ''
    void (async () => {
      const setup = await import('../pulls/ghSetup.ts')
      const machine = setup.machineFor(projectId, context.machineId)
      const plan = installPlan(tool, machine.local)
      if (!plan) return
      if (plan.kind === 'command' && !machine.client) return unreachable()
      if (plan.kind === 'page') return void (await import('../settings/external.ts')).openExternal(plan.url).catch(() => {})
      setup.runInSetupSheet(projectId, plan.title, plan.command, done(context), context.machineId)
    })().catch(() => {})
  },
}

const signIn: ProblemActionHandler = {
  available: () => true,
  run: (action, context) => {
    const provider = text(action, 'provider')
    void (async () => {
      if (provider === 'gh') {
        const setup = await import('../pulls/ghSetup.ts')
        return setup.machineFor(context.projectId ?? '').client ? setup.signInGh(context.projectId ?? '', done(context)) : unreachable()
      }
      // A machine that isn't paired is fixed where machines are managed, not with an account.
      if (provider === 'machine') return (await import('../settings/SettingsScreen.tsx')).openSettingsTab('machines')
      const kind = provider ? providerOf(provider) : null
      // The same sheet Settings opens: it runs `useAccountLogin` (browser, pasted code, terminal). With an `instance`
      // it signs that account in again; without one it adds an account.
      const instance = text(action, 'instance')
      // Antigravity's own login is the machine's terminal login, which only Accounts signs in, by that name.
      if (kind && !(kind === 'antigravity' && instance === 'default')) return (await import('../dialogs/store.ts')).showDialog({ kind: 'account', provider: kind, ...(instance ? { instance } : {}) })
      ;(await import('../settings/SettingsScreen.tsx')).openSettingsTab('accounts')
    })().catch(() => {})
  },
}

/** A failed turn's "Use another account": the Add account sheet for the agent, whatever account it ran with. */
const useAnotherAccount: ProblemActionHandler = {
  available: (action) => !!text(action, 'provider') && !!providerOf(text(action, 'provider') as string),
  run: (action) => {
    const kind = providerOf(text(action, 'provider') ?? '')
    if (kind) void import('../dialogs/store.ts').then(({ showDialog }) => showDialog({ kind: 'account', provider: kind })).catch(() => {})
  },
}

/** Installs or updates an agent in the window's terminal sheet, on the machine `context` is about. */
export async function setUpAgent(kind: ProviderKind, mode: 'install' | 'update', context: ActionContext): Promise<void> {
  const setup = await import('../pulls/ghSetup.ts')
  const projectId = context.projectId ?? ''
  const machine = setup.machineFor(projectId, context.machineId)
  const plan = agentPlan(kind, mode, machine.local)
  if (!plan) return
  if (!machine.client) return unreachable()
  setup.runInSetupSheet(projectId, plan.title, plan.command, done(context), context.machineId)
}

/** An agent older than Kybern needs: its update command in the window's terminal sheet. */
const updateAgent: ProblemActionHandler = {
  available: (action) => !!text(action, 'provider') && !!providerOf(text(action, 'provider') as string),
  run: (action, context) => {
    const kind = providerOf(text(action, 'provider') ?? '')
    if (kind) void setUpAgent(kind, 'update', context).catch(() => {})
  },
}

const openSettings: ProblemActionHandler = {
  available: () => true,
  run: (action) => {
    void import('../settings/SettingsScreen.tsx').then(({ tabNamed, openSettings }) => {
      // The daemon's `section` names a Settings tab, and `anchor` a section on it to land on.
      const section = text(action, 'section') ?? 'general'
      const anchor = text(action, 'anchor')
      openSettings({ tab: tabNamed(section), ...(anchor === 'acp-agents' ? { section: anchor } : {}) })
    }).catch(() => {})
  },
}

/** Sign in to an MCP gateway server (`params.server`): the same flow as its Settings row and Sign in card (`mcp/signIn.ts`). */
const mcpSignIn: ProblemActionHandler = {
  available: (action) => !!text(action, 'server'),
  run: (action, context) => {
    const server = text(action, 'server')
    if (!server) return
    void (async () => {
      const [{ signInTo }, { machineOfProjectId }] = await Promise.all([import('../mcp/signIn.ts'), import('../state.ts')])
      await signInTo(server, context.projectId ? machineOfProjectId(context.projectId) : undefined)
    })().catch(() => {})
  },
}

/** Settings → Tools, at the server's row when `params.server` names one. */
const openTools: ProblemActionHandler = {
  available: () => true,
  run: (action) => { void import('../mcp/focus.ts').then(({ openToolsSettings }) => openToolsSettings(text(action, 'server'))).catch(() => {}) },
}

/** A sandbox can't start for want of a sign-in or a key: the sheet that fixes it, over whatever is open. */
const sandboxSheet = (sheet: (action: ProblemViewAction) => SandboxSheet | null): ProblemActionHandler => ({
  available: (action) => sheet(action) !== null,
  run: (action, context) => {
    const open = sheet(action)
    if (!open) return
    void Promise.all([import('../sandboxes/store.ts'), import('../state.ts')]).then(([{ showSandboxSheet }, { machineOfThreadId }]) => {
      // A sign-in is fixed where the thread's sandbox starts from: the machine that keeps the thread.
      const machineId = context.threadId ? machineOfThreadId(context.threadId, (context.thread as { machineId?: string } | undefined)?.machineId) : undefined
      showSandboxSheet(open.kind === 'sign_in' && machineId ? { ...open, machineId } : open)
    }).catch(() => {})
  },
})

/** The service to connect again (`params.service`), else Settings → Sandboxes. */
const sandboxSettings: ProblemActionHandler = {
  available: () => true,
  run: (action) => {
    const service = text(action, 'service')
    if (service) void import('../sandboxes/store.ts').then(({ showSandboxSheet }) => showSandboxSheet({ kind: 'connect', service })).catch(() => {})
    else void import('../settings/SettingsScreen.tsx').then(({ openSettingsTab }) => openSettingsTab('sandboxes')).catch(() => {})
  },
}
/** The sandbox of `context.thread` again. Where no thread is known yet (one that couldn't be started), doing it again is the same. */
const sandboxRetry: ProblemActionHandler = {
  available: (_, context) => !!context.thread || !!context.retry,
  run: (_, context) => {
    const { thread } = context
    if (thread) void import('../sandboxes/recover.ts').then(({ retrySandbox }) => retrySandbox(thread)).catch(() => {})
    else context.retry?.()
  },
}
const sandboxRunHere: ProblemActionHandler = {
  available: (_, context) => !!context.thread,
  run: (action, { thread }) => { if (thread) void import('../sandboxes/recover.ts').then(({ runHere }) => runHere(thread, action.params?.leave_unsaved === true)).catch(() => {}) },
}

/** What keeps a project from being removed: one thread of each sandbox (`params.threads`). */
const sandboxDelete: ProblemActionHandler = {
  available: (action) => threadsOf(action).length > 0,
  run: (action) => { void import('../sandboxes/actions.ts').then(({ leadToDelete }) => leadToDelete(threadsOf(action))).catch(() => {}) },
}
const threadsOf = ({ params }: ProblemViewAction): string[] => (Array.isArray(params?.threads) ? params.threads.filter((id) => typeof id === 'string') : [])

const retry: ProblemActionHandler = { available: (_, context) => !!context.retry, run: (_, context) => context.retry?.() }

const chooseModel: ProblemActionHandler = { available: (_, context) => !!context.chooseModel, run: (_, context) => context.chooseModel?.() }

const copyDetails: ProblemActionHandler = {
  available: (_, context) => !!context.detail,
  run: (_, context) => { if (context.detail) void writeClipboardText(context.detail).catch(() => {}) },
}

const update: ProblemActionHandler = {
  available: () => true,
  run: () => {
    void (async () => {
      const { checkForAppUpdate, getAppUpdate, openUpdateDetails } = await import('../platform/update.ts')
      await checkForAppUpdate({ manual: true })
      // This app may already be current (the older Kybern is another computer's), or unable to update itself: About says which.
      if (getAppUpdate().version) openUpdateDetails()
      else (await import('../settings/SettingsScreen.tsx')).openSettingsTab('about')
    })().catch(() => {})
  },
}

const signInSheet = sandboxSheet((action) => { const agent = providerOf(text(action, 'agent') ?? ''); return agent ? { kind: 'sign_in', agent } : null })
/** `params.prefer` says that Kybern has a sign-in which only has to be chosen: that, and then the message again. */
const sandboxSignIn: ProblemActionHandler = {
  available: signInSheet.available,
  run: (action, context) => {
    const agent = providerOf(text(action, 'agent') ?? '')
    if (!agent || text(action, 'prefer') !== 'kybern') return signInSheet.run(action, context)
    void import('../sandboxes/useKyberns.ts').then(({ useKybernsSignIn }) => useKybernsSignIn(agent, context.threadId, context.retry)).catch(() => {})
  },
}

/** Every action id a Problem can name. */
export const PROBLEM_ACTIONS: Readonly<Record<string, ProblemActionHandler>> = {
  install_tool: installTool,
  sign_in: signIn,
  use_another_account: useAnotherAccount,
  update_agent: updateAgent,
  open_settings: openSettings,
  mcp_sign_in: mcpSignIn,
  open_tools_settings: openTools,
  sandbox_sign_in: sandboxSignIn,
  sandbox_github: sandboxSheet(() => ({ kind: 'github_token' })),
  sandbox_settings: sandboxSettings,
  sandbox_retry: sandboxRetry,
  sandbox_run_here: sandboxRunHere,
  sandbox_delete: sandboxDelete,
  open_machines: { available: () => true, run: () => openSettings.run({ id: 'open_settings', label: '', params: { section: 'machines' } }, {}) },
  retry,
  choose_model: chooseModel,
  update,
  connect_sign_in: { available: () => true, run: () => { void import('../connect/store.ts').then(({ openConnectSheet }) => openConnectSheet('sign-in')).catch(() => {}) } },
  connect_settings: { available: () => true, run: () => { void import('../connect/Notices.tsx').then(({ openConnectSettings }) => openConnectSettings()).catch(() => {}) } },
  // `describeProblem` names it `copy_detail`; the issue and the daemon's wire spelling is `copy_details`.
  copy_detail: copyDetails,
  copy_details: copyDetails,
}

/** The button for `action`, or `null` when the id is unknown or cannot run with `context`. */
export function resolveAction(action: ProblemViewAction | undefined, context: ActionContext = {}, testId?: string): ProblemButton | null {
  if (!action) return null
  const handler = Object.hasOwn(PROBLEM_ACTIONS, action.id) ? PROBLEM_ACTIONS[action.id] : undefined
  if (!handler || !handler.available(action, context)) return null
  return { label: action.label, onClick: () => handler.run(action, context), ...(testId ? { testId } : {}) }
}
