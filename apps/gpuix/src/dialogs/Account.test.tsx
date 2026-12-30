// The Add an account picker lists Antigravity alongside the other sign-in agents (issue #347). Adding
// it always makes a named account with a profile of its own; the computer's own `agy` login is signed in only when
// asked for as its terminal login.
import { afterEach, describe, expect, test } from 'bun:test'
import { useEffect } from 'react'
import type { ProviderKind, ProviderStatus } from '../../../../packages/kybern-client/src/types.ts'
import { harness } from './gpuixHarness.tsx'
import { showDialog, useDialog } from './store.ts'

const { accountPickerOptions, antigravityAccountsBlocked } = await import('./accountPicker.ts')
const { Account, PickStep } = await import('./Account.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const { setNav } = await import('../nav/store.ts')

const provider = (kind: ProviderKind, display_name: string, available = true): ProviderStatus => ({
  kind,
  display_name,
  available,
  supported_permission_modes: [],
  supports_fork: false,
  supports_model_switch: true,
  models: [],
  instances: ['default'],
})

const ALL_PROVIDERS: ProviderStatus[] = [
  provider('claude-code', 'Claude Code'),
  provider('codex', 'Codex'),
  provider('cursor', 'Grok Build'),
  provider('antigravity', 'Antigravity'),
  provider('grok-build', 'Grok Build'),
  provider('opencode', 'OpenCode'),
  provider('pi', 'Pi'),
  provider('omp', 'Oh My Pi'),
]

afterEach(() => {
  showDialog(null)
  setNav({ providers: [], providersLoaded: false })
})

describe('accountPickerOptions', () => {
  test('lists Antigravity alongside Claude Code, Codex and Grok Build, once, and still hides non-account agents', () => {
    const options = accountPickerOptions(ALL_PROVIDERS)
    expect(options.map((o) => o.kind)).toEqual(['claude-code', 'codex', 'cursor', 'antigravity'])
    expect(options.every((o) => !o.disabled && o.disabledReason === undefined)).toBe(true)
    // An older daemon runs only its second kind, which knows one login: there is no Grok Build account to add.
    const older = ALL_PROVIDERS.map((p) => (p.kind === 'cursor' ? { ...p, available: false } : p))
    expect(accountPickerOptions(older).map((o) => o.kind)).toEqual(['claude-code', 'codex', 'antigravity'])
  })

  test('asks to update a daemon from before named accounts, signed in or not', () => {
    expect(antigravityAccountsBlocked(true, 'fedora')).toBeUndefined()
    const reason = antigravityAccountsBlocked(false, 'fedora')
    expect(reason).toBe('Update Kybern on fedora to add an Antigravity account.')
    const agy = accountPickerOptions(ALL_PROVIDERS, reason).find((o) => o.kind === 'antigravity')!
    expect(agy.disabled).toBe(true)
    expect(agy.disabledReason).toBe(reason)
    // An uninstalled Antigravity stays clickable, so it opens Agent providers instead.
    const uninstalled = ALL_PROVIDERS.map((p) => (p.kind === 'antigravity' ? { ...p, available: false } : p))
    expect(accountPickerOptions(uninstalled, reason).find((o) => o.kind === 'antigravity')!.disabled).toBe(false)
  })
})

describe('PickStep Antigravity tile', () => {
  test('adding Antigravity on a signed-out computer opens a new named account straight away, never its own login', () => {
    setNav({ providers: ALL_PROVIDERS, providersLoaded: true })
    const observed: { dialog: ReturnType<typeof useDialog> } = { dialog: null }
    function Observer() {
      const dialog = useDialog()
      useEffect(() => { observed.dialog = dialog }, [dialog])
      return null
    }
    const h = harness()
    try {
      h.render(<ThemeProvider><Observer /><Account close={() => {}} /></ThemeProvider>)
      h.fire(h.find('account-provider-antigravity')!, { eventType: 'click' })
      h.fire(h.find('account-start')!, { eventType: 'click' })
      const added = () => (observed.dialog?.kind === 'account' ? observed.dialog.items?.map((item) => [item.kind, item.named, item.ownLogin ?? false, item.instance]) : undefined)
      expect(added()).toEqual([['antigravity', true, false, undefined]])
    } finally {
      h.close()
    }
  })
})
