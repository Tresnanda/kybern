// The rail usage card's accounts: every account of the agent on any machine, the one in use open on its limits, the others with
// what is left of them. A press makes one the default everywhere; an account signed in nowhere offers its sign-in.
// `nav/NavRail.tsx` mounts it.
import { MENU, menuFill, menuRow } from '../kit/menuRow.tsx'
import { useEffect, type ReactNode } from 'react'
import type { ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Label, useTheme } from '../ui.tsx'
import { limitTone, PROVIDER_NAMES } from '../shared/lib/providerUsage.ts'
import { AccountDot, toneColor } from './AccountMark.tsx'
import { askAccountLimits } from './accounts.ts'
import { readMachine, useAccountsEverywhere, type UnifiedView } from '../accounts/store.ts'
import { chipsFor, usableMachines } from '../accounts/chips.ts'
import { makeDefault, signIn } from '../accounts/actions.ts'
import { planOnMachine } from '../accounts/queue.ts'
import { isUpdating } from '../../../../packages/kybern-client/src/updateRun.ts'
import { retryMachineUpdate, useUpdateRun } from '../machines/network.ts'
import { toastProblem } from '../problems/toast.ts'
import { leftOf, outdatedMachineLabel, outdatedMachines, type UnifiedAccount } from '../accounts/unified.ts'

/** The card's accounts of an agent: those with an identity or a name, and any login that can be used. */
export function cardAccounts(view: UnifiedView, kind: ProviderKind): UnifiedAccount[] {
  const group = view.groups.find((g) => g.kind === kind)
  return group?.accounts.filter((account) => !account.terminalOnly || usableMachines(account).length > 0) ?? []
}

/** Opening the card re-reads limits live: here, and on every other machine that has one of these accounts. */
export function useCardRefresh(kind: ProviderKind, view: UnifiedView) {
  const remote = cardAccounts(view, kind).flatMap((account) => account.presences.map((p) => p.machineId)).filter((id) => id !== view.primaryId)
  const ids = [...new Set(remote)].sort().join(',')
  useEffect(() => { askAccountLimits({ refresh: true }) }, [kind])
  useEffect(() => { for (const id of ids.split(',').filter(Boolean)) void readMachine(id, { refresh: true }) }, [kind, ids])
}

/** The machines an account is on, short enough for the card: all of them, or the first two and how many more. */
export const machineList = (names: readonly string[], total: number) =>
  names.length === total && total > 2 ? 'All machines' : names.length > 2 ? `${names.slice(0, 2).join(' · ')} +${names.length - 2}` : names.join(' · ')

/** The accounts, and `limits` where they belong: in the account they are of. With one account there is nothing to choose. */
export function CardAccounts({ kind, limits }: { kind: ProviderKind; limits: ReactNode }) {
  const t = useTheme()
  const view = useAccountsEverywhere()
  const accounts = cardAccounts(view, kind)
  const outdated = outdatedMachines(view.machines)
  const updateRun = useUpdateRun()
  const alone = accounts.length < 2 && accounts.every((account) => usableMachines(account).length > 0)
  const owner = alone ? undefined : accounts.find((account) => account.isDefault && usableMachines(account).length > 0)
  return <>
    {!owner && <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: MENU.px, paddingRight: MENU.px, paddingTop: 4, paddingBottom: 8 }}>{limits}</div>}
    {!alone && <div testId={`rail-accounts-${kind}`} role="radiogroup" aria-label={`Default ${PROVIDER_NAMES[kind] ?? kind} account`} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {accounts.map((account) => <CardAccountRow key={account.id} account={account} view={view} limits={account === owner ? limits : undefined} onChoose={() => { if (!account.isDefault) void makeDefault(view, account) }} />)}
    </div>}
    {outdated.map((machine) => {
      const row = updateRun[machine.machineId]
      const updating = !!row && isUpdating(row)
      return <div key={machine.machineId} testId={`rail-account-outdated-${machine.machineId}`} style={{ ...menuRow(t), minHeight: 36, paddingRight: 6 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{outdatedMachineLabel(machine.name)}</Label>
        <Button testId={`rail-account-update-${machine.machineId}`} size="sm" busy={updating} disabled={updating} onClick={() => void retryMachineUpdate(machine.machineId).catch((error) => toastProblem(error, { action: `update ${machine.name}`, machine: machine.name }))}>Update</Button>
      </div>
    })}
  </>
}

function CardAccountRow({ account, view, limits, onChoose }: { account: UnifiedAccount; view: UnifiedView; /** Its limits, on the account in use. */ limits?: ReactNode; onChoose: () => void }) {
  const t = useTheme()
  const left = leftOf(account, Date.now())
  const machines = usableMachines(account)
  const several = view.machines.length > 1
  const usable = machines.length > 0
  // On every machine is what one expects; only some, or none, is worth a line.
  const detail = !several ? (account.email && account.email !== account.name ? account.email : null) : !usable ? 'Signed out' : machines.length < view.machines.length ? machineList(machines, view.machines.length) : null
  // Machines that could have it and don't: an account signed in nowhere offers its sign-in here.
  const missing = chipsFor(account, view.machines).filter((chip) => chip.state === 'add' || (chip.state === 'signed_out' && !chip.terminal))
  const here = usable ? undefined : missing.find((chip) => chip.machineId === view.primaryId) ?? missing[0]
  const tone = left === null ? 'normal' : limitTone(100 - left)
  const title = <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, opacity: usable ? 1 : 0.7 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}><Label color={t.text} lineHeight={18} truncate>{account.name}</Label><AccountDot color={account.color} /></div>
      {detail && <Label color={t.textTertiary} size={12} lineHeight={16} truncate>{detail}</Label>}
    </div>
    {usable && !limits && left !== null && <Label color={tone === 'normal' ? t.textSecondary : toneColor(t, tone)} size={13} lineHeight={18} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' } as never}>{`${Math.round(left)}% left`}</Label>}
    {here && <Button testId={`rail-account-signin-${account.id}`} size="sm" onClick={() => signIn([planOnMachine(account, { machineId: here.machineId, name: here.machine })])}>Sign in</Button>}
  </div>
  const box = { display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: MENU.px, paddingRight: here ? 6 : MENU.px, paddingTop: 7, paddingBottom: limits ? 10 : 7, borderRadius: MENU.rowRadius } as const
  if (!usable) return <div testId={`rail-account-${account.id}`} style={box}>{title}</div>
  return <div testId={`rail-account-${account.id}`} style={{ display: 'flex', flexDirection: 'column' }}>
    <div testId={`rail-account-choose-${account.id}`} role="radio" aria-checked={account.isDefault} aria-label={account.name} tabIndex={0} onClick={onChoose} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onChoose() }}
      style={{ ...box, ...(account.isDefault ? menuFill(t, { selected: true }) : { cursor: 'pointer', hover: menuFill(t, { active: true }) }) }}>
      {title}
      {limits}
    </div>
  </div>
}
