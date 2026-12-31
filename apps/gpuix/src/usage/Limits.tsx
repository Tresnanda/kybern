// What is left of an account, as the rail's card and the environment panel show it.
import type { ProviderLimits } from '../../../../packages/kybern-client/src/types.ts'
import { limitLabel, limitLeftLabel, limitPace, limitUsed, resetIn } from '@/lib/providerUsage'
import { Label, useTheme } from '../ui.tsx'
import { LimitMeter } from './AccountMark.tsx'

/** What is left of each limit: the number, its bar, and when it comes back, said once for limits that come back together. */
export function Limits({ entry, now }: { entry: ProviderLimits; now: number }) {
  const t = useTheme()
  const resets = entry.limits.map((limit) => resetIn(limit.resets_at, now))
  return (
    <>
      {entry.limits.map((limit, i) => {
        const used = limitUsed(limit, now)
        const pace = limitPace(limit, now)
        const reset = resets[i] !== resets[i + 1] ? resets[i] : null
        const label = limitLabel(limit, entry.provider)
        return (
          <div key={`${limit.window_minutes ?? ''}-${limit.name}`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
              <Label color={t.textSecondary} size={13} lineHeight={18} truncate>{label}</Label>
              <Label color={t.text} size={13} lineHeight={18} weight={600} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' } as never}>{limitLeftLabel(limit, now)}</Label>
            </div>
            {used !== null && <LimitMeter left={100 - used} pace={pace} label={label} />}
            {(reset || pace?.short) && (
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
                <Label color={t.textTertiary} size={12} lineHeight={16} truncate>{reset ?? ''}</Label>
                {pace?.short && <Label color={t.warning} size={12} lineHeight={16}>{pace.label}</Label>}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}
