// Settings → Sandboxes, the limit on what they may cost in a month. What they cost is on the Sandboxes page.
import { useEffect, useState } from 'react'
import { parseSandboxMoney, personTimeZone, sandboxCurrencySign, sandboxLimitNote, sandboxMoneyInput, sandboxMonthlyLimit } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import type { SandboxLimitStatus } from '../../../../packages/kybern-client/src/types.ts'
import { TextField } from '../kit/Field.tsx'
import { getClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from './controls.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'

export function SandboxMonthlyLimit() {
  const { settings } = useSettings()
  const limit = settings?.sandboxes?.monthly_limit
  const micros = limit?.micros ?? 0
  const [status, setStatus] = useState<SandboxLimitStatus | null>(null)
  useEffect(() => {
    let current = true
    setStatus(null)
    // Whether it is reached. Without an answer the row says what the limit does.
    if (micros) getClient()?.call('sandboxes.cost', { time_zone: personTimeZone() }).then((cost) => { if (current) setStatus(cost.limit ?? null) }, () => {})
    return () => { current = false }
  }, [micros])
  if (!settings) return null
  return <Section title="Cost">
    <Row testId="sandbox-monthly-limit" title="Monthly limit" description={sandboxLimitNote(status)}>
      <LimitField micros={micros} currency={limit?.currency ?? 'USD'} />
    </Row>
  </Section>
}

/** Empty is off. Only an amount can be typed. */
function LimitField({ micros, currency }: { micros: number; currency: string }) {
  const t = useTheme()
  const shown = micros > 0 ? sandboxMoneyInput(micros) : ''
  const [draft, setDraft] = useState(shown)
  const [adopted, setAdopted] = useState(micros)
  if (micros !== adopted) { setAdopted(micros); setDraft(shown) }
  const commit = () => {
    const off = /^\D*0*$/.test(draft.trim())
    const next = off ? 0 : parseSandboxMoney(draft)
    if (next === null) return setDraft(shown)
    setDraft(next ? sandboxMoneyInput(next) : '')
    if (next === micros) return
    const current = latestSettings()?.sandboxes
    void updateSettings({ sandboxes: { ...current, monthly_limit: sandboxMonthlyLimit(next, current?.monthly_limit) } })
  }
  return <TextField
    testId="sandbox-monthly-limit-field" label="Monthly limit" placeholder="Off" width={96} value={draft} onChange={(text) => setDraft(text.replace(/[^\d.,]/g, ''))}
    leading={draft ? <Label color={t.textSecondary} size={13} lineHeight={18} style={{ pointerEvents: 'none', marginRight: -4 }}>{sandboxCurrencySign(currency)}</Label> : undefined}
    onBlur={commit} onSubmit={commit}
    onKeyDown={(e) => { if (e.key === 'escape') setDraft(shown) }}
  />
}
