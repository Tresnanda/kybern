import type { GroupChoice } from '../groups/tray.ts'
import { namedAgents } from '../../../../packages/kybern-client/src/grokBuild.ts'
import {readAccounts} from '../requests/accounts.ts'
import { load, save } from '../shell/persist.ts'
import { addPending, pendingFor, removePending, updatePending, type PendingSend } from './pending.ts'
import { asSendFailure, sendFailure } from './failure.ts'
import { newChats } from './newChats.ts'
import { bytesSource, openSource, type UploadSource } from './uploadSource.ts'
import { uploadHeaders } from '../../../../packages/kybern-client/src/uploadHeaders.ts'
import type { ClipboardImage } from './clipboard.ts'
import { queueSend, reportHeld, watchOutbox } from './outbox.ts'
import type { NewChatCreate, QueuedCreate } from '../../../../packages/kybern-client/src/newChat.ts'
import { ATTACHMENT_LIMIT_BYTES, attachmentBytes, queuedCreate, type MachineChoice } from '../../../../packages/kybern-client/src/machineTarget.ts'
import { HELD_CREATE_PREFIX } from '../../../../packages/kybern-client/src/pendingSends.ts'
import { problemOf } from '../../../../packages/kybern-client/src/problem.ts'
import { OfflineError } from '../../../../packages/kybern-client/src/machines.ts'
import { ConnectionClosedError, type KybernClient } from '../../../../packages/kybern-client/src/client.ts'
// Composer data and actions: the agent catalog, settings and accounts, the open
// thread's next-message target, queued follow-ups, and the home screen's draft
// choices. Every RPC here is the one the desktop uses (`state/rpc.ts`,
// `views/Thread.tsx`, `views/Draft.tsx`), so behaviour stays in step.
//
// The desktop keeps draft choices, favorites and recents in localStorage; here
// they live for the session only.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { useRef, useSyncExternalStore } from 'react'
import { clientFor, machineHub } from '../machines/index.ts'
import { noteThreadUse } from '../nav/recentProjects.ts'
import type { SandboxTarget } from '../sandboxes/model.ts'
import { localClient, threadClient, projectClient, machineOfThreadId, getState, refreshLists, selectPaneThread, getFocusedPaneId, getPane, getPaneState, setPane, usePaneAccess, useApp } from '../state.ts'
import type { MentionPart } from '../../../../packages/kybern-client/src/userInput.ts'
import type {
  AccountSummary,
  GitBranchesResult,
  PermissionMode,
  ProjectId,
  ProviderInstance,
  ProviderKind,
  ProviderStatus,
  QueuedMessage,
  SandboxSignInFrom,
  Settings,
  Thread,
  MachineId,
  ThreadId,
  ThreadsCreateParams,
  ThreadTargetState,
  UserMessage,
  ContentPart,
  SandboxSystem,
} from '../../../../packages/kybern-client/src/types.ts'
import type { DraftReferences } from './Completion.tsx'
import type { FavoriteModel } from '../../../../packages/kybern-client/src/models.ts'
import { gpuixCacheDir } from '../platform/os.ts'

export interface DraftChoices {
  /** `null` follows `settings.default_permission_mode`. */
  mode: PermissionMode | null
  provider: (ProviderInstance & { pinAccount?: boolean }) | null
  models: Partial<Record<ProviderKind, { model?: string; effort?: string }>>
  /** `undefined` is the project used last (`nav/recentProjects.ts`); `null` is Free chat. */
  projectId: ProjectId | null | undefined
  worktree: boolean | null
  baseBranch: string | null
  /** Group projects: the members and per-member branches of the new chat (`groups/tray.ts`), for one project. */
  group?: GroupChoice | null
  /** Source member path → target member path, keyed by logical project, source project id and target machine. */
  groupPaths?: Record<string, Record<string, string>>
  /** The machine a new chat starts on, by logical project (`composer/machineTarget.ts`): the pick, and the last machine used.
   *  A missing entry follows the default (the machine you are at). */
  machines?: Record<string, MachineId>
  /** The sandbox a project's new chats run in (`sandboxes/choice.ts`); a missing entry is a computer. */
  sandboxes?: Record<ProjectId, SandboxTarget>
  /** The service that was chosen last, for a project without a choice of its own. */
  sandboxLast?: { service: string }
  /** The size that was chosen last at each service: an id from `sandboxes.sizes`. */
  sandboxSizes?: Record<string, string>
  /** What a project's new sandboxes run: the system that was chosen last for it. */
  sandboxSystems?: Record<ProjectId, SandboxSystem>
  /** The new chat was opened from the Sandboxes page. */
  sandboxNext?: boolean
  /** The agent a chat in a sandbox gets, apart from the computer's (`packages/kybern-client/src/sandboxAgentChoice.ts`). */
  sandboxAgent?: ProviderKind
  /** Models chosen in a sandbox's list, apart from the computer's. */
  sandboxModels?: Partial<Record<ProviderKind, { model?: string; effort?: string }>>
  /** The sign-in chosen for an agent that has two at a service, by service. It counts for one new sandbox. */
  sandboxSignIns?: Record<string, Partial<Record<ProviderKind, SandboxSignInFrom>>>
}

/** What the composer reads from another machine: its agents, accounts and settings (the local ones are `ComposerData`'s own). */
export interface RemoteLists {
  providers: ProviderStatus[]
  accounts: AccountSummary[]
  settings: Settings | null
  loading: boolean
  /** The machine answered once; until then the lists are empty, not "no agents". */
  loaded: boolean
}

export interface ComposerData {
  providers: ProviderStatus[]
  providersLoading: boolean
  settings: Settings | null
  accounts: AccountSummary[]
  target: { threadId: ThreadId; state: ThreadTargetState } | null
  /** Per-account model catalog of the open thread's target (`providers.accounts.catalog`). */
  catalog: { key: string; status: ProviderStatus } | null
  catalogLoading: string | null
  queued: Record<ThreadId, QueuedMessage[]>
  /** The branches of a project's checkout; `machineId` is unset for the machine the user is at. `fetching` while the remotes are fetched. */
  branches: { projectId: ProjectId; machineId?: MachineId | undefined; result: GitBranchesResult; fetching?: boolean } | null
  draft: DraftChoices
  favorites: FavoriteModel[]
  recents: Record<string, string[]>
  remote: Record<MachineId, RemoteLists>
}

const initialData: ComposerData = {
  providers: [],
  providersLoading: false,
  settings: null,
  accounts: [],
  target: null,
  catalog: null,
  catalogLoading: null,
  queued: {},
  branches: null,
  draft: { mode: null, provider: null, models: {}, projectId: undefined, worktree: null, baseBranch: null, group: null },
  favorites: [],
  recents: {},
  remote: {},
}
let data: ComposerData = { ...initialData, ...load<Partial<Pick<ComposerData, 'draft' | 'favorites' | 'recents'>>>('kybern.composer.choices', {}) }
const targets = new Map<string, NonNullable<ComposerData['target']>>()
const catalogs = new Map<string, NonNullable<ComposerData['catalog']>>()
const catalogLoads = new Map<string, string>()
const paneDrafts = new Map<string, DraftChoices>()
const listeners = new Set<() => void>()
function scopedData(paneId: string, threadId: string | null): ComposerData {
  if (!paneDrafts.has(paneId)) paneDrafts.set(paneId, data.draft)
  return { ...data, draft: paneDrafts.get(paneId) ?? data.draft,
    target: threadId ? targets.get(threadId) ?? (data.target?.threadId === threadId ? data.target : null) : null,
    catalog: threadId ? catalogs.get(threadId) ?? null : null,
    catalogLoading: threadId ? catalogLoads.get(threadId) ?? null : null }
}

export function patch(next: Partial<ComposerData> | ((d: ComposerData) => Partial<ComposerData>)) {
  const previous = data
  data = { ...data, ...(typeof next === 'function' ? next(data) : next) }
  if (data.target) { targets.set(data.target.threadId, data.target); if (targets.size > 100) targets.delete(targets.keys().next().value!) }
  if (data.draft !== previous.draft || data.favorites !== previous.favorites || data.recents !== previous.recents) save('kybern.composer.choices', { draft: savedDraft(data.draft), favorites: data.favorites, recents: data.recents })
  for (const l of listeners) l()
}

/** What survives a restart: a group chat's repositories and branches, and a sandbox's sign-in, are picked for one chat, never
 *  remembered for the next. */
const savedDraft = ({ group: _group, sandboxNext: _next, sandboxSignIns: _signIns, ...draft }: DraftChoices): DraftChoices => draft

export function patchDraft(next: Partial<DraftChoices>, paneId = getFocusedPaneId()) {
  const draft = { ...(paneDrafts.get(paneId) ?? data.draft), ...next }
  paneDrafts.set(paneId, draft)
  if ('projectId' in next) {
    const pane = getPane(paneId)
    if (pane) setPane(paneId, { draft: { ...pane.draft, projectId: next.projectId ?? undefined }, generation: pane.generation + 1 })
  }
  if (paneDrafts.size > 100) paneDrafts.delete(paneDrafts.keys().next().value!)
  // Keep the last choices as the defaults for future panes and legacy callers.
  patch({ draft })
}

export const getData = (paneId = getFocusedPaneId()) => scopedData(paneId, getPaneState(paneId).selectedId)

export function useComposer<T>(select: (d: ComposerData) => T): T {
  const pane = usePaneAccess()
  const threadId = useApp(s => s.selectedId)
  const frozen = useRef(scopedData(pane.id, threadId))
  if (!pane.frozen) frozen.current = scopedData(pane.id, threadId)
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => select(pane.frozen ? frozen.current : scopedData(pane.id, threadId)),
  )
}

function need(client: ReturnType<typeof localClient>) {
  if (!client) throw new Error('Start kybernd, then reopen this window')
  return client
}
/** The client of the machine that owns the thread. Pass `machineId` when the thread is not listed (a child another machine runs), else the owner is guessed from the id. */
function rpc(threadId?: ThreadId, machineId?: string) { return need(threadId ? threadClient(threadId, machineId) : localClient()) }


// ---- catalog, settings, accounts ----

let loadedFor: unknown = null

/** Load what the composer reads, once per connection. */
export function ensureLoaded() {
  const client = localClient()
  if (!client || client === loadedFor || getState().status !== 'open') return
  loadedFor = client
  // Sends waiting in this machine's outbox for a machine that is away (`composer/outbox.ts`).
  watchOutbox(client, () => localClient() === client)
  client.onNotification('settings.changed', (params) => {
    if (localClient() !== client) return
    const settings = (params as { settings?: Settings } | null)?.settings
    if (settings && client === localClient()) patch({ settings })
    void loadProviders(false).catch(() => {})
  })
  // Like the desktop's provider cache: paint the last catalog at once, since
  // `providers.list` probes every agent CLI and can take seconds.
  const cached = readProviderCache(providerCacheKey(client))
  if (cached && !data.providers.length) patch({ providers: cached })
  void loadProviders(false).catch(() => {})
  void client.call('settings.get', {}).then((settings) => { if (localClient() === client) patch({ settings }) }).catch(() => {})
  void readAccounts(client)
    .then((r) => { if (localClient() === client) patch({ accounts: r.accounts }) })
    .catch(() => {})
}

/** Read the account list again (an account was added, changed or removed elsewhere, e.g. Settings). */
export function refreshComposerAccounts(accounts?: AccountSummary[]) {
  const client = localClient()
  if (!client) return Promise.resolve()
  if (accounts) { patch({ accounts }); return Promise.resolve() }
  return readAccounts(client).then((r) => { if (localClient() === client) patch({ accounts: r.accounts }) }).catch(() => {})
}

let providerLoad: Promise<ProviderStatus[]> | null = null
export function loadProviders(force: boolean, projectId?: ProjectId): Promise<ProviderStatus[]> {
  if (providerLoad && !force) return providerLoad
  patch({ providersLoading: true })
  const owner = () => projectId ? projectClient(projectId) : localClient(), client = need(owner())
  const request = client
    .call('providers.list', { ...(projectId ? { project_id: projectId } : {}), ...(force ? { force_refresh: true } : {}) })
    .then((r) => {
      const providers = namedAgents(r.providers)
      if (owner() !== client) return providers
      patch({ providers })
      if (!projectId) writeProviderCache(providerCacheKey(client), providers)
      return providers
    })
    .finally(() => {
      if (owner() !== client) return
      if (providerLoad === request) providerLoad = null
      patch({ providersLoading: false })
    })
  providerLoad = request
  return request
}

const CACHE_DIR = gpuixCacheDir('cache')
const cacheFile = (key: string) => path.join(CACHE_DIR, `providers-${key.replace(/[^a-z0-9]+/gi, '_')}.json`)

/** One catalog per machine, by its id: another machine's client has no address (ADE-109), and a tunnel's address changes. */
export function providerCacheKey(client: Pick<KybernClient, 'info' | 'endpoint'>): string | null {
  const id = client.info?.machine_id ?? client.info?.environment_id ?? client.endpoint.environmentId
  return id ? `machine-${id}` : null
}

function readProviderCache(key: string | null): ProviderStatus[] | null {
  if (!key) return null
  try {
    return namedAgents(JSON.parse(readFileSync(cacheFile(key), 'utf8')) as ProviderStatus[])
  } catch {
    return null
  }
}

function writeProviderCache(key: string | null, providers: ProviderStatus[]) {
  if (!key) return
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(cacheFile(key), JSON.stringify(providers))
  } catch {
    // A cache miss only costs the first paint.
  }
}

/** A machine's agents, accounts and settings, for a composer that starts a chat there or shows a thread it owns. One load per
 *  machine at a time; `force` probes the agent CLIs again. A machine that cannot be reached keeps what it last answered. */
const remoteLoads = new Map<MachineId, Promise<void>>()
export function loadMachineLists(machineId: MachineId, force = false, projectId?: ProjectId): Promise<void> {
  const running = remoteLoads.get(machineId)
  if (running && !force) return running
  const empty: RemoteLists = { providers: [], accounts: [], settings: null, loading: false, loaded: false }
  const set = (next: Partial<RemoteLists>) => patch((d) => ({ remote: { ...d.remote, [machineId]: { ...empty, ...d.remote[machineId], ...next } } }))
  let owner: ReturnType<typeof clientFor>
  try { owner = clientFor(machineId) } catch { set({ loading: false }); return Promise.resolve() }
  set({ loading: true })
  const load = Promise.all([
    owner.call('providers.list', { ...(projectId ? { project_id: projectId } : {}), ...(force ? { force_refresh: true } : {}) }),
    readAccounts(owner),
    owner.call('settings.get', {}),
  ]).then(([providers, accounts, settings]) => set({ providers: namedAgents(providers.providers), accounts: accounts.accounts, settings, loading: false, loaded: true }))
    .catch(() => set({ loading: false }))
    .finally(() => { if (remoteLoads.get(machineId) === load) remoteLoads.delete(machineId) })
  remoteLoads.set(machineId, load)
  return load
}

// ---- the open thread's next-message target ----

const targetSeq = new Map<string, number>()
export async function loadTarget(threadId: ThreadId, machineId?: string) {
  // A new chat the daemon has not made yet has no target; its composer loads it once the thread exists.
  if (newChats.uncreated(threadId)) return
  const client = rpc(threadId, machineId)
  const seq = (targetSeq.get(threadId) ?? 0) + 1
  targetSeq.set(threadId, seq)
  try {
    const state = await client.call('threads.target.get', { thread_id: threadId })
    if (threadClient(threadId, machineId) === client && seq === targetSeq.get(threadId)) patch({ target: { threadId, state } })
  } catch {
    // An old daemon has no target API; the thread's own fields stand in.
  }
}

const catalogSeq = new Map<string, number>()
/** `refreshAccountCatalog` in `views/Thread.tsx`. */
export async function loadCatalog(threadId: ThreadId, provider: ProviderInstance, projectId: ProjectId, force: boolean, machineId?: string) {
  const key = `${threadId}:${provider.kind}:${provider.instance}`
  const client = rpc(threadId, machineId)
  const seq = (catalogSeq.get(threadId) ?? 0) + 1
  catalogSeq.set(threadId, seq)
  catalogLoads.set(threadId, key)
  patch({ catalogLoading: key })
  try {
    const status = await client.call('providers.accounts.catalog', { provider, project_id: projectId, force_refresh: force })
    if (threadClient(threadId, machineId) === client && seq === catalogSeq.get(threadId)) { catalogs.set(threadId, { key, status }); if (catalogs.size > 100) catalogs.delete(catalogs.keys().next().value!); patch({ catalog: { key, status } }) }
    return status
  } finally {
    if (threadClient(threadId, machineId) === client && seq === catalogSeq.get(threadId)) { catalogLoads.delete(threadId); patch({ catalogLoading: null }) }
  }
}

/** `changePermission`: `threads.update`, then the target again. */
export async function setThreadMode(threadId: ThreadId, mode: PermissionMode, machineId?: string) {
  const client = rpc(threadId, machineId)
  await client.call('threads.update', { thread_id: threadId, permission_mode: mode })
  if (threadClient(threadId, machineId) !== client) return
  await refreshLists()
  if (threadClient(threadId, machineId) === client) await loadTarget(threadId, machineId)
}

/** `chooseTarget` with the thread's target and a new model/effort. */
export async function setThreadModel(threadId: ThreadId, model: string | undefined, effort: string | undefined, machineId?: string) {
  const current = data.target?.threadId === threadId ? data.target.state : null
  const thread = getState().threads.find((t) => t.id === threadId) ?? getState().open.thread
  const provider = current?.target.provider ?? thread?.provider
  if (!provider) return
  const client = rpc(threadId, machineId)
  const state = await client.call('threads.target.set', {
    thread_id: threadId,
    target: { provider, model, effort },
    inherit_account: !current?.account_override,
  })
  if (threadClient(threadId, machineId) === client) patch({ target: { threadId, state } })
}

// ---- sending ----

/** Optimistic follow-ups whose `queue.add` has not answered yet. */
const queueing = new Set<string>()

export async function loadQueue(threadId: ThreadId) {
  // A chat waiting in the outbox, or a thread on a machine that is away, has no queue to read.
  if (newChats.uncreated(threadId)) return
  let client: ReturnType<typeof rpc>
  try { client = rpc(threadId) } catch { return }
  try {
    const r = await client.call('queue.list', { thread_id: threadId })
    if (threadClient(threadId) !== client) return
    // Follow-ups still on their way to `queue.add` keep their place: a reload must not blink them out.
    patch((d) => {
      const listed = r.messages.filter((m) => m.thread_id === threadId)
      const local = (d.queued[threadId] ?? []).filter((m) => queueing.has(m.id) && !listed.some((l) => l.id === m.id))
      return { queued: { ...d.queued, [threadId]: [...listed, ...local] } }
    })
  } catch {
    // Older daemons have no queue.
  }
}

/** Optimistic: a send or steer shows as a pending user block on this frame and this returns before the daemon answers;
 * a rejection stays on that block as "Not sent" with Retry (`pending.ts`). A queued follow-up joins the queue list at
 * once and rejects (the composer gets the text back) when `queue.add` fails. */
export async function sendToThread(threadId: ThreadId, message: UserMessage, delivery: 'send' | 'queue' | 'steer') {
  noteThreadUse(threadId)
  if (delivery === 'queue') {
    const client = rpc(threadId), item: QueuedMessage = { id: crypto.randomUUID(), thread_id: threadId, message }
    queueing.add(item.id)
    patch((d) => ({ queued: { ...d.queued, [threadId]: [...(d.queued[threadId] ?? []), item] } }))
    try {
      await inflight.get(threadId)
      await client.call('queue.add', item)
    } catch (e) {
      patch((d) => ({ queued: { ...d.queued, [threadId]: (d.queued[threadId] ?? []).filter((m) => m.id !== item.id) } }))
      throw e
    } finally { queueing.delete(item.id) }
    if (threadClient(threadId) === client) await loadQueue(threadId)
    return
  }
  const send: PendingSend = { id: crypto.randomUUID(), threadId, message, at: new Date().toISOString(), delivery, state: 'sending' }
  addPending(send)
  const before = inflight.get(threadId)
  if (delivery === 'steer') { void (before ?? Promise.resolve()).then(() => deliverPending(send)); return }
  track(threadId, deliverPending(send))
}

/** A thread's send the daemon has not answered yet. A follow-up (queued or steered) waits for it, so it cannot reach the
 *  daemon first and overtake it: a worktree thread's send can take seconds, while `queue.add` on a thread that is not
 *  running yet starts its turn at once. Never rejects (`deliverPending` catches). */
const inflight = new Map<ThreadId, Promise<void>>()
function track(threadId: ThreadId, done: Promise<void>) {
  inflight.set(threadId, done)
  void done.then(() => { if (inflight.get(threadId) === done) inflight.delete(threadId) })
}

async function deliverPending(send: PendingSend) {
  try {
    if (send.delivery === 'send' && newChats.uncreated(send.threadId)) {
      // The daemon has no row for this new chat yet: its create runs again with the same thread id (a Retry, or an
      // edited first message with its own id). The daemon answers a repeat from the first call.
      const chat = newChats.get(send.threadId)!
      const done = await newChats.retry(send.threadId, chat.messageId === send.id ? undefined : { message: send.message, messageId: send.id })
      if (done?.state === 'failed') return updatePending(send.threadId, send.id, { state: 'failed', error: asSendFailure(done.error ?? '') })
      if (done?.adoptedId) return adoptNewChat(getFocusedPaneId(), send.threadId, done.adoptedId, send.id)
      if (done?.state === 'waiting') return updatePending(send.threadId, send.id, { state: 'waiting', ...(done.machineId ? { machineId: done.machineId } : {}) })
    } else if (send.delivery === 'send') await rpc(send.threadId).call('threads.send', { thread_id: send.threadId, message: send.message, message_id: send.id })
    else await rpc(send.threadId).call('threads.steer', { thread_id: send.threadId, id: send.id, message: send.message })
    updatePending(send.threadId, send.id, { state: 'accepted' })
  } catch (e) {
    // The thread's machine is away: the message waits in the outbox and goes when the machine returns.
    const machine = send.delivery === 'send' && e instanceof OfflineError ? machineOfThreadId(send.threadId) : undefined
    if (machine) {
      try { return await queueSend(machine, { thread_id: send.threadId, message: send.message, message_id: send.id }) } catch (queueError) { e = queueError }
    }
    updatePending(send.threadId, send.id, { state: 'failed', error: sendFailure(e) })
  }
}

/** Retry a failed send with its own id: a daemon that did accept it answers with the same turn (`turn_started_receipt`). A
 * steer whose turn has ended goes as a normal send. */
export function retryPending(threadId: ThreadId, id: string) {
  const send = pendingFor(threadId).find((p) => p.id === id && p.state === 'failed')
  if (!send) return
  const thread = getState().threads.find((t) => t.id === threadId) ?? getState().open.thread
  const live = thread?.status === 'running' || thread?.status === 'awaiting-approval'
  const next: PendingSend = { ...send, delivery: send.delivery === 'steer' && !live ? 'send' : send.delivery, state: 'sending', error: undefined }
  addPending(next)
  if (next.delivery === 'send') track(threadId, deliverPending(next))
  else void deliverPending(next)
}

/** What the composer held when it sent: the text with its chips and the attachments with their previews. */
export interface SentDraft {
  text: string
  attachments: readonly { id: string; name: string; media_type: string; size: number; label: string; path: string }[]
  references: DraftReferences | null
}
// Keyed by the sent message's parts: a pending send keeps that array as its bubble's message, and it goes with it.
const sentDrafts = new WeakMap<readonly ContentPart[], SentDraft>()
export function rememberSentDraft(parts: readonly ContentPart[], draft: SentDraft) { sentDrafts.set(parts, draft) }

// A failed send's Edit puts the whole draft back into that thread's composer (`ComposerView` registers by draft key).
const restorers = new Map<string, (draft: SentDraft) => void>()
export function onComposerRestore(draftKey: string, restore: (draft: SentDraft) => void) {
  restorers.set(draftKey, restore)
  return () => { if (restorers.get(draftKey) === restore) restorers.delete(draftKey) }
}
/** `draftKey` without its pane prefix (`main:thread:<id>`): the focused pane's composer first, else any showing it. Restores
 *  the draft `parts` were sent from; without one (sent elsewhere), `fallbackText`. */
export function restoreToComposer(draftKey: string, parts: readonly ContentPart[], fallbackText: string): boolean {
  const keys = [...restorers.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const restore = restorers.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!restore) return false
  restore(sentDrafts.get(parts) ?? { text: fallbackText, attachments: [], references: null })
  return true
}

// A chip made outside the composer (an element ⌥-clicked in the Preview) goes into that thread's composer at its caret.
const chipInserters = new Map<string, (part: MentionPart) => void>()
/** Chips made while no composer showed the thread (its Preview tab was in front): they land when its composer is back. */
const waitingChips = new Map<string, MentionPart[]>()
export function onComposerInsertChip(draftKey: string, insert: (part: MentionPart) => void) {
  chipInserters.set(draftKey, insert)
  // The registered key carries its pane prefix (`main:thread:<id>`); the waiting chips are keyed without it.
  const bare = draftKey.slice(draftKey.indexOf(':') + 1)
  const waiting = waitingChips.get(bare)
  if (waiting) { waitingChips.delete(bare); for (const part of waiting) setTimeout(() => insert(part), 0) }
  return () => { if (chipInserters.get(draftKey) === insert) chipInserters.delete(draftKey) }
}
/** Inserts `part` into the composer showing `draftKey` (without its pane prefix): the focused pane's first. False when none shows it. */
export function insertChipIntoComposer(draftKey: string, part: MentionPart): boolean {
  const keys = [...chipInserters.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const insert = chipInserters.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!insert) {
    waitingChips.set(draftKey, [...(waitingChips.get(draftKey) ?? []).slice(-7), part])
    return false
  }
  insert(part)
  return true
}

// A picture made outside the composer (a phone's screenshot) is attached to that thread's message, like the chips above.
const imageTakers = new Map<string, (image: ClipboardImage) => void>()
const waitingImages = new Map<string, ClipboardImage[]>()
export function onComposerAttach(draftKey: string, attach: (image: ClipboardImage) => void) {
  imageTakers.set(draftKey, attach)
  const bare = draftKey.slice(draftKey.indexOf(':') + 1), waiting = waitingImages.get(bare)
  if (waiting) { waitingImages.delete(bare); for (const image of waiting) setTimeout(() => attach(image), 0) }
  return () => { if (imageTakers.get(draftKey) === attach) imageTakers.delete(draftKey) }
}
/** False when no composer shows the thread: it gets the picture once one does. */
export function attachToComposer(draftKey: string, image: ClipboardImage): boolean {
  const keys = [...imageTakers.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`)), focused = `${getFocusedPaneId()}:${draftKey}`
  const attach = imageTakers.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!attach) { waitingImages.set(draftKey, [...(waitingImages.get(draftKey) ?? []).slice(-7), image]); return false }
  attach(image)
  return true
}

export async function removeQueued(threadId: ThreadId, id: string) {
  const client = rpc(threadId)
  await client.call('queue.remove', { thread_id: threadId, id })
  if (threadClient(threadId) === client) await loadQueue(threadId)
}

/** A queued follow-up sent into the running turn now. It leaves the queue first, so the turn's end cannot deliver it too;
 *  if the queue no longer has it (the turn just ended and sent it), nothing more is sent. A steer whose turn has ended by
 *  then goes as a normal send (`deliverPending`). */
export async function steerQueued(threadId: ThreadId, item: QueuedMessage) {
  await removeQueued(threadId, item.id)
  await sendToThread(threadId, item.message, 'steer')
}

export async function interruptThread(threadId: ThreadId) {
  await rpc(threadId).call('threads.interrupt', { thread_id: threadId })
}

/** A new chat from the home screen, optimistic (`composer/newChats.ts`): the thread gets its id here, its row and page show
 *  on this frame with the prompt as a pending bubble, and `create` makes it on the daemon behind them. A failure stays on the
 *  thread page as the bubble's "Not sent" with Retry and Edit; both reuse the thread id. Returns the thread id. */
export function launchNewChat(opts: {
  paneId?: string
  threadId: ThreadId
  thread: Thread
  message: UserMessage
  worktree: boolean
  /** Makes the thread with `thread_id` = `threadId` and delivers `message` with `message_id` = `messageId`. */
  create: NewChatCreate
  /** The chat is made on another machine (`thread.machineId`); its name says who a waiting send waits for. */
  machine?: { id: MachineId; name: string }
}): ThreadId {
  const paneId = opts.paneId ?? getFocusedPaneId()
  const client = rpc()
  const send: PendingSend = { id: crypto.randomUUID(), threadId: opts.threadId, message: opts.message, at: new Date().toISOString(), delivery: 'send', state: 'sending' }
  addPending(send)
  const started = newChats.start({ threadId: opts.threadId, messageId: send.id, message: opts.message, worktree: opts.worktree, thread: opts.thread, ...(opts.machine ? { machineId: opts.machine.id, machineName: opts.machine.name } : {}) }, opts.create)
  track(opts.threadId, started.then((chat) => {
    if (chat.adoptedId) return adoptNewChat(paneId, opts.threadId, chat.adoptedId, send.id)
    if (chat.state === 'failed') updatePending(opts.threadId, send.id, { state: 'failed', error: asSendFailure(chat.error ?? '') })
    // Queued for a machine that is away: the bubble stays, with no timeout, until the machine takes it (`watchOutbox`).
    else if (chat.state === 'waiting') updatePending(opts.threadId, send.id, { state: 'waiting', ...(chat.machineId ? { machineId: chat.machineId } : {}) })
    else if (chat.messageId === send.id) updatePending(opts.threadId, send.id, { state: 'accepted' })
    // The list catches up behind the page; nothing waits for it.
    if (localClient() === client) void refreshLists()
  }))
  void selectPaneThread(paneId, opts.threadId)
  return opts.threadId
}

/** `threads.create` on another machine's client. A machine that is away (or goes away while the call is out) gets the create
 *  through the outbox of the machine the user is at instead, with the same thread and message ids, so the machine that takes it
 *  later answers a repeat from the first delivery. */
export async function createOnMachine(target: Pick<MachineChoice, 'machineId' | 'state'>, params: ThreadsCreateParams & { thread_id: ThreadId }): Promise<Thread | QueuedCreate> {
  if (target.state === 'online') {
    try { return await clientFor(target.machineId).call('threads.create', params) } catch (error) { if (!(error instanceof OfflineError)) throw error }
  }
  // The machine the user is at keeps the attachments for the outbox up to the upload limit (#446); above it the app holds
  // the chat and sends it, attachments and all, when the machine is back.
  if (attachmentBytes(params.message) > ATTACHMENT_LIMIT_BYTES) return holdCreate(target.machineId, params)
  try {
    const item = await need(localClient()).call('outbox.enqueue', { target: target.machineId, operation: queuedCreate(params) })
    return { queued: { outboxId: item.id } }
  } catch (error) {
    if (problemOf(error)?.subject === QUEUED_ATTACHMENTS) return holdCreate(target.machineId, params)
    throw error
  }
}

/** The daemon's word for a queued send whose attachments are over the limit (`network/asset_push.rs`). */
const QUEUED_ATTACHMENTS = 'queued_attachments'

/** A new chat whose attachments are too large for the outbox: it waits here, as `held:<thread>`, until its machine is back,
 *  then its attachments upload there from the machine the user is at and the chat is made. Only while the app is open. */
function holdCreate(machineId: MachineId, params: ThreadsCreateParams & { thread_id: ThreadId }): QueuedCreate {
  const id = `${HELD_CREATE_PREFIX}${params.thread_id}`
  const source = need(localClient())
  void (async () => {
    for (;;) {
      const owner = await reachable(machineId)
      try {
        const parts = []
        for (const part of params.message?.parts ?? []) parts.push(part.type === 'attachment' ? { ...part, asset_id: (await copyAsset(source, part, machineId)).id } : part)
        await owner.call('threads.create', { ...params, ...(params.message ? { message: { parts } } : {}) })
        return reportHeld(id, 'delivered')
      } catch (error) {
        // It went away again mid-way: wait for it once more.
        if (!(error instanceof OfflineError)) throw error
      }
    }
  })().catch((error) => reportHeld(id, 'failed', sendFailure(error)))
  return { queued: { outboxId: id } }
}

/** The machine's client once it can be reached. */
function reachable(machineId: MachineId): Promise<KybernClient> {
  return new Promise((resolve) => {
    let off: (() => void) | undefined
    const now = () => { try { const owner = clientFor(machineId); off?.(); resolve(owner); return true } catch { return false } }
    if (!now()) off = machineHub().onMachinesChanged(() => { now() })
  })
}

/** An upload on `source`, uploaded again to `machineId`. */
async function copyAsset(source: KybernClient, part: { asset_id: string; name: string; media_type: string }, machineId: MachineId): Promise<UploadedAsset> {
  const response = await source.fetch(`/assets/${part.asset_id}`, { headers: { origin: 'tauri://localhost' } })
  if (!response.ok) throw new Error(`${part.name} is no longer on this computer. Attach it again.`)
  return uploadBytes(part.name, part.media_type, await response.arrayBuffer(), undefined, machineId)
}

/** The daemon made the thread under its own id (one that ignores ours): its copy replaces the optimistic one, and a page
 *  still showing ours follows it. */
function adoptNewChat(paneId: string, from: ThreadId, to: ThreadId, sendId: string) {
  // A new chat is made on the machine the user is at.
  const client = localClient()
  removePending(from, sendId)
  newChats.forget(from)
  void refreshLists().then(() => {
    if (localClient() === client && getPane(paneId)?.selectedId === from) void selectPaneThread(paneId, to)
  })
}

/** Lists the branches at once (local, then remote-tracking), then again after fetching every remote. */
export async function loadBranches(projectId: ProjectId, machineId?: MachineId) {
  const empty = { projectId, machineId, result: { current: null, branches: [] } }
  // A project only an offline machine has: the branch chip waits with no branches instead of failing.
  const pick = () => (machineId ? clientFor(machineId) : projectClient(projectId))
  const client = (() => { try { return need(pick()) } catch { return null } })()
  if (!client) { patch({ branches: empty }); return }
  const current = () => { try { return pick() === client && data.branches?.projectId === projectId && data.branches.machineId === machineId } catch { return false } }
  try {
    const result = await client.call('git.branches', { project_id: projectId, include_remote: true })
    if (pick() !== client) return
    patch({ branches: { projectId, machineId, result, fetching: true } })
  } catch {
    if (pick() !== client) return
    patch({ branches: empty })
    return
  }
  try {
    const result = await client.call('git.branches', { project_id: projectId, include_remote: true, fetch: true })
    if (current()) patch({ branches: { projectId, machineId, result } })
  } catch {
    if (current()) patch((d) => ({ branches: d.branches && { ...d.branches, fetching: false } }))
  }
}

// ---- attachments ----

/** The client of the machine an attachment goes to: another machine's reaches it on its current route (`fetch`). */
function assetsOwner(threadId?: ThreadId, machineId?: MachineId) {
  return machineId ? clientFor(machineId) : rpc(threadId)
}

export interface UploadedAsset {
  id: string
  name: string
  media_type: string
  size: number
}

/** Sends a file to the daemon's `/assets`, piece by piece, so a big one is neither held in memory nor blind: `onProgress` hears
 *  how much is out. `signal` cancels it, and the daemon then keeps nothing. */
export async function sendUpload(source: UploadSource, { threadId, machineId }: { threadId?: ThreadId; machineId?: MachineId } = {}, options: { signal?: AbortSignal; onProgress?: (sent: number) => void } = {}): Promise<UploadedAsset> {
  let sent = 0
  async function* body() {
    for await (const piece of source.stream()) {
      yield piece
      sent += piece.length
      options.onProgress?.(sent)
    }
  }
  const headers = uploadHeaders(source.name, source.mediaType)
  const response = await assetsOwner(threadId, machineId).fetch('/assets', {
    method: 'POST',
    headers: { origin: 'tauri://localhost', ...headers, 'content-length': String(source.size) },
    body: (source.size ? body() : new Uint8Array()) as unknown as BodyInit,
    ...(options.signal ? { signal: options.signal } : {}),
  })
  // A daemon never answers this itself: the one that relays couldn't reach the machine the file is for.
  if (response.status === 502 || response.status === 504) throw new ConnectionClosedError((await response.text()).trim())
  if (!response.ok) throw new Error('The file didn’t arrive. Try again.', { cause: `${response.status} ${(await response.text()).trim()}` })
  const asset = (await response.json()) as UploadedAsset
  // A daemon that only knows the plain name: the message still carries the file's own.
  return asset.name === headers['x-kybern-filename'] ? { ...asset, name: source.name } : asset
}

/** `sendUpload` of a file on this computer. */
export const uploadPath = async (path: string, threadId?: ThreadId, machineId?: MachineId) => sendUpload(await openSource(path), { threadId, machineId })

/** An attachment uploaded again, to the machine a draft moved to (#432): a pasted image from its data URI, a file from its path. */
export const uploadAgain = async (attachment: { name: string; media_type: string; path: string }, threadId?: ThreadId, machineId?: MachineId, onProgress?: (part: number) => void) => {
  const source = await openSource(attachment.path, attachment.name, attachment.media_type)
  return sendUpload(source, { threadId, machineId }, { onProgress: (sent) => onProgress?.(source.size ? sent / source.size : 1) })
}

/** Bytes in memory (a clipboard image, a picture of an element) as an upload. */
export const uploadBytes = async (name: string, mediaType: string, bytes: ArrayBuffer | Uint8Array, threadId?: ThreadId, machineId?: MachineId) =>
  sendUpload(bytesSource(name, mediaType, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)), { threadId, machineId })
