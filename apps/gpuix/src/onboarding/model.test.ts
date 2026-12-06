import { describe, expect, test } from 'bun:test'
import type { AccountSummary, ProviderKind, ProviderStatus } from '../../../../packages/kybern-client/src/types.ts'
import { BLUR_MAX, DEFAULT_VARIANT_MATERIAL, defaultVariantMaterial, normalizeVariantMaterial } from '../platform/translucency.ts'
import { applyMaterialPatch } from './prefsModel.ts'
import {
  agentCommand,
  applyOverride,
  contentSlider,
  deriveAgent,
  isReturningUser,
  materialPatch,
  optionOf,
  pickDefault,
  shouldOnboard,
  statusLine,
  type AgentState,
  type GateInput,
} from './model.ts'

const gate = (over: Partial<GateInput> = {}): GateInput => ({ listsLoaded: true, connected: true, projects: 0, threads: 0, threadOpen: false, completed: false, forced: false, ...over })

describe('gate', () => {
  test('opens on a brand-new install', () => expect(shouldOnboard(gate())).toBe(true))
  test('waits for the daemon and the lists', () => {
    expect(shouldOnboard(gate({ listsLoaded: false }))).toBe(false)
    expect(shouldOnboard(gate({ connected: false }))).toBe(false)
  })
  test('never opens for a returning user', () => {
    expect(shouldOnboard(gate({ projects: 1 }))).toBe(false)
    expect(shouldOnboard(gate({ threads: 2 }))).toBe(false)
    expect(shouldOnboard(gate({ threadOpen: true }))).toBe(false)
    expect(shouldOnboard(gate({ completed: true }))).toBe(false)
  })
  test('the developer flag opens it on an existing data directory', () => {
    expect(shouldOnboard(gate({ forced: true, projects: 3, completed: true }))).toBe(true)
    expect(shouldOnboard(gate({ forced: true, listsLoaded: false }))).toBe(false)
  })
  test('a window with data and no mark is a returning user', () => {
    expect(isReturningUser({ projects: 1, threads: 0, completed: false })).toBe(true)
    expect(isReturningUser({ projects: 0, threads: 0, completed: false })).toBe(false)
    expect(isReturningUser({ projects: 1, threads: 0, completed: true })).toBe(false)
  })
})

describe('default agent', () => {
  const ready = (...kinds: ProviderKind[]) => kinds
  test('follows provider order until the user picks', () => {
    expect(pickDefault(ready('codex', 'cursor'), null)).toBe('codex')
    // Claude Code finishes detecting later and takes over.
    expect(pickDefault(ready('codex', 'cursor', 'claude-code'), null)).toBe('claude-code')
    expect(pickDefault(ready('pi', 'omp'), null)).toBe('omp')
  })
  test('stays put once picked', () => {
    expect(pickDefault(ready('claude-code', 'codex'), 'codex')).toBe('codex')
    expect(pickDefault(ready('codex', 'claude-code', 'cursor'), 'cursor')).toBe('cursor')
  })
  test('a pick that is no longer ready is dropped', () => expect(pickDefault(ready('claude-code'), 'codex')).toBe('claude-code'))
  test('nothing ready, no default', () => expect(pickDefault([], null)).toBeNull())
})

describe('status line (SPEC §3d)', () => {
  const states = (s: Partial<Record<ProviderKind, AgentState>>) => s
  const mac = 'this Mac'
  test('an agent without models is never something to sign in to', () => expect(statusLine(states({ 'claude-code': 'ready', omp: 'models', opencode: 'missing' }), 'claude-code', mac)).toBe('Claude Code is ready. Add more agents anytime to use them side by side.'))
  test('the default is the user pick, not the first ready', () => expect(statusLine(states({ 'claude-code': 'ready', codex: 'ready' }), 'codex', mac)).toContain('New chats start with Codex.'))
})

describe('agent state', () => {
  const status = (over: Partial<ProviderStatus> = {}): ProviderStatus => ({ kind: 'codex', display_name: 'Codex', available: true, supported_permission_modes: [], supports_fork: false, supports_model_switch: false, instances: [], ...over })
  const account = (state: AccountSummary['status']): AccountSummary => ({ provider: { kind: 'codex', instance: 'default' }, name: 'default', status: state, is_default: true, projects: [], managed: false, can_sign_out: false })
  test('checking until the daemon answers', () => {
    expect(deriveAgent(undefined, [], false)).toBe('checking')
    expect(deriveAgent(undefined, [], true)).toBe('checking')
  })
  test('missing, update, ready, sign in, unknown', () => {
    expect(deriveAgent(status({ available: false }), [], true)).toBe('missing')
    expect(deriveAgent(status({ available: false, binary_path: '/usr/bin/codex' }), [], true)).toBe('update')
    expect(deriveAgent(status(), [account('signed_in')], true)).toBe('ready')
    expect(deriveAgent(status(), [account('needs_sign_in')], true)).toBe('signin')
    expect(deriveAgent(status(), [account('unknown')], true)).toBe('unknown')
    expect(deriveAgent(status(), [], true)).toBe('unknown')
  })
  test('omp, OpenCode and pi are ready when installed with models, whatever an account probe says', () => {
    // omp signed in only to Google Antigravity inside omp: `omp models ls --json` lists its models; `omp auth-broker status` says not_configured.
    const antigravity = [{ id: 'google-antigravity/gemini-3-pro', display_name: 'Gemini 3 Pro', provider: 'google-antigravity' }, { id: 'google-antigravity/claude-opus-4-6', display_name: 'Claude Opus 4.6', provider: 'google-antigravity' }]
    const omp = status({ kind: 'omp', display_name: 'Oh My Pi', models: antigravity })
    const signedOut = { ...account('signed_out'), provider: { kind: 'omp' as const, instance: 'default' } }
    expect(deriveAgent(omp, [signedOut], true)).toBe('ready')
    expect(deriveAgent(omp, [], true)).toBe('ready')
    expect(deriveAgent(status({ kind: 'opencode', models: [{ id: 'crofai/x', display_name: 'X', provider: 'crofai' }] }), [], true)).toBe('ready')
    expect(deriveAgent(status({ kind: 'pi', models: [{ id: 'anthropic/y', display_name: 'Y', provider: 'anthropic' }] }), [account('needs_sign_in')], true)).toBe('ready')
    // Apple's on-device model is listed on every Mac and says nothing about the providers set up in omp.
    expect(deriveAgent(status({ kind: 'omp', models: [{ id: 'apple/on-device', display_name: 'Apple AFM 3 Core', provider: 'apple' }] }), [], true)).toBe('models')
    expect(deriveAgent(status({ kind: 'omp', models: [] }), [signedOut], true)).toBe('models')
    expect(applyOverride('models', 'assumed')).toBe('ready')
    expect(deriveAgent(status({ kind: 'omp', available: false }), [], true)).toBe('missing')
    // Never a sign-in command for them.
    expect(agentCommand('omp', 'login')).toBeNull()
    expect(agentCommand('opencode', 'login')).toBeNull()
    expect(agentCommand('pi', 'login')).toBeNull()
  })
  test('what the user is doing wins', () => {
    expect(applyOverride('signin', 'waiting')).toBe('waiting')
    expect(applyOverride('missing', 'installing')).toBe('installing')
    expect(applyOverride('unknown', 'assumed')).toBe('ready')
    expect(applyOverride('missing', 'assumed')).toBe('missing')
  })
})

describe('window material', () => {
  const base = normalizeVariantMaterial({})
  test('Translucent sidebar is exactly the shipped default, so picking it on a fresh install changes nothing', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const fresh = { ...defaultVariantMaterial(platform), material: 'translucent' as const }
      expect(applyMaterialPatch(fresh, materialPatch('sidebar', platform))).toEqual(fresh)
    }
    expect(applyMaterialPatch(base, materialPatch('sidebar', process.platform))).toEqual({ ...DEFAULT_VARIANT_MATERIAL, material: 'translucent' })
  })
  test('written values round-trip to the same option', () => {
    for (const option of ['solid', 'sidebar', 'full'] as const) expect(optionOf(applyMaterialPatch(base, materialPatch(option, 'darwin')))).toBe(option)
    const full = applyMaterialPatch(base, materialPatch('full', 'darwin'))
    expect(full).toMatchObject({ sidebarOpacity: 85, contentOpacity: 85, blur: BLUR_MAX })
    expect(full.surfaceOpacity).toBe(60)
  })
  test('the content slider switches sidebar and full', () => {
    expect(contentSlider(99).option).toBe('full')
    expect(contentSlider(60).option).toBe('full')
    expect(contentSlider(100).option).toBe('sidebar')
    const dragged = applyMaterialPatch(applyMaterialPatch(base, materialPatch('sidebar', 'darwin')), contentSlider(70).patch)
    expect(optionOf(dragged)).toBe('full')
    expect(optionOf(applyMaterialPatch(dragged, contentSlider(100).patch))).toBe('sidebar')
  })
})
