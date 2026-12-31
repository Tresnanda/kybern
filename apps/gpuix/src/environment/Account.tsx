// The account the thread runs on and what is left of it. Its menu has every limit, as the rail's card shows them.
import { useEffect } from 'react'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { readMachine, useAccountsEverywhere } from '../accounts/store.ts'
import { accountAt, leftOf } from '../accounts/unified.ts'
import { MENU, menuFill, MenuLead, menuRow, MenuText } from '../kit/menuRow.tsx'
import { goPage } from '../nav/history.ts'
import { askLimits } from '../nav/live.ts'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { limitTone, PROVIDER_NAMES } from '@/lib/providerUsage'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { AccountUsageRing, toneColor } from '../usage/AccountMark.tsx'
import { askAccountLimits, setUsageAnchor } from '../usage/accounts.ts'
import { Limits } from '../usage/Limits.tsx'

export function ThreadAccount({ thread, machineId }: { thread: Thread; machineId?: string }) {
  const t = useTheme()
  const view = useAccountsEverywhere()
  const machine = machineId ?? view.primaryId
  const { kind, instance } = thread.provider
  const account = accountAt(view.groups, machine, thread.provider)
  useEffect(() => {
    if (machine === view.primaryId) { askLimits(true); askAccountLimits({ refresh: true }) } else void readMachine(machine, { refresh: true })
  }, [machine, kind, instance])
  const now = Date.now()
  const entry = account?.limit?.entry
  const left = account ? leftOf(account, now) : null
  if (!account || !entry || left === null) return null
  const tone = limitTone(100 - left)
  const agent = PROVIDER_NAMES[kind] ?? kind
  return <Menu testId="environment-account" width={288} trigger={(open) => <div style={{ display: 'flex', width: '100%', borderRadius: MENU.rowRadius, ...(open ? menuFill(t, { active: true }) : { hover: menuFill(t, { active: true }) }) }}>
    <div style={{ ...menuRow(t), width: '100%', minWidth: 0, cursor: 'pointer', pointerEvents: 'none' }}>
      <MenuLead><ProviderMark kind={kind} size={14} /></MenuLead>
      <MenuText>{account.terminalOnly ? agent : account.name}</MenuText>
      <AccountUsageRing left={left} size={14} />
      <Label color={tone === 'normal' ? t.textTertiary : toneColor(t, tone)} size={12} lineHeight={16} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' } as never}>{`${Math.round(left)}% left`}</Label>
    </div>
  </div>}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: MENU.px, paddingRight: MENU.px, paddingTop: 8, paddingBottom: 8 }}><Limits entry={entry} now={now} /></div>
    <MenuSeparator />
    <MenuItem id="usage" testId="environment-account-usage" label="Usage" onSelect={() => { if (machine === view.primaryId) setUsageAnchor(kind, instance); goPage('usage') }} />
  </Menu>
}
