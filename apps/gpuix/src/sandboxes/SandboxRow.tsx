// One sandbox on the Sandboxes page: what it is, what it does and what it cost this month. One thread in it is named in the row,
// and the row opens it. More, or agents at work for one, open in place: each of the person's threads, never an agent by itself.
import { useState } from 'react'
import { sandboxSpendFigure } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import { canSleepListed, listedName, listedPlace, sandboxAgentCount, sandboxListWord, sandboxNeedsYou } from '../../../../packages/kybern-client/src/sandboxList.ts'
import { sandboxServiceName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { SandboxUse } from '../../../../packages/kybern-client/src/types.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { Tabular } from '../kit/Tabular.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Collapse } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { askDeletePrepared, askDeleteSandbox, sleepSandbox, threadOfListed } from './actions.ts'
import type { KeptSandbox } from './list.ts'
import { ServiceTile } from './ServiceTile.tsx'

/** The row menu's button. */
const MENU = 28
const TILE = 32
const GAP = 12
/** The rows that are open, while the app runs: going to a thread and back finds them as they were. */
const opened = new Set<string>()
/** In the column of amounts: "<$0.01", and "$4.20+" where a part isn't known. The spoken name has the words. */
const short = (amount: string) => amount.replace(/^less than /, '<').replace(/^at least (.*)$/, '$1+')
const onKeys = (act: () => void) => (e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') act() }

export function SandboxRow({ item, gutter }: { item: KeptSandbox; gutter: number }) {
  const t = useTheme()
  const { box_id, used_by, machineId, prepared } = item
  const [open, setOpen] = useState(opened.has(box_id))
  const only = used_by.length === 1 && !used_by[0]!.agents?.length ? used_by[0]! : null
  const several = !only && used_by.length > 0
  const toggle = () => { if (open) opened.delete(box_id); else opened.add(box_id); setOpen(!open) }
  const act = only ? () => openThread(only.thread_id, machineId) : several ? toggle : undefined
  const name = listedName(item)
  const word = sandboxListWord(item.state)
  const amount = sandboxSpendFigure(item.cost)
  const place = [...listedPlace(item), ...(only ? [only.title || 'Untitled'] : [])].join(' · ')
  const focus = { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 }
  return <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: gutter, paddingRight: gutter }}>
    <div style={{ position: 'relative' }}>
      <div
        testId={`sandbox-row-${box_id}`} aria-label={[name, word, `${amount} this month`, sandboxServiceName(item.service), place].filter(Boolean).join(', ')}
        {...(act ? { role: 'button', tabIndex: 0, onClick: act, onKeyDown: onKeys(act), ...(several ? { 'aria-expanded': open } : {}) } : { role: 'group' })}
        style={{ display: 'flex', alignItems: 'center', gap: GAP, minHeight: 56, paddingLeft: 12, paddingRight: 12 + MENU + 8, borderRadius: 12, ...(act ? { cursor: 'pointer', hover: { backgroundColor: ink(t, 0.05) }, focusVisible: focus } : {}) }}
      >
        <ServiceTile service={item.service} size={TILE} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Label color={t.text} size={14} lineHeight={20} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{name}</Label>
            {several && <Chevron open={open} size={12} color={t.textSecondary} />}
          </div>
          {place && <Label color={t.textSecondary} size={13} lineHeight={18} truncate>{place}</Label>}
        </div>
        <Label color={sandboxNeedsYou(item.state) ? t.text : t.textSecondary} size={13} lineHeight={18} style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{word}</Label>
        <div testId={`sandbox-row-cost-${box_id}`} style={{ display: 'flex', justifyContent: 'flex-end', minWidth: 60, flexShrink: 0 }}><Tabular color={t.text} size={13} lineHeight={18}>{short(amount)}</Tabular></div>
      </div>
      {/* It lies beside the row's own button, not in it: a press on it must not open the row. */}
      <div style={{ position: 'absolute', right: 12, top: 14, display: 'flex' }}><RowMenu item={item} name={name} /></div>
    </div>
    {several && <Collapse open={open}>
      <div testId={`sandbox-row-${box_id}-open`} style={{ display: 'flex', flexDirection: 'column', paddingLeft: TILE + GAP, paddingBottom: 8 }}>
        {used_by.map((use) => <Use key={use.thread_id} use={use} onOpen={() => openThread(use.thread_id, machineId)} />)}
      </div>
    </Collapse>}
  </div>
}

function Use({ use, onOpen }: { use: SandboxUse; onOpen: () => void }) {
  const t = useTheme()
  const title = use.title || 'Untitled'
  const agents = use.agents?.length ? sandboxAgentCount(use.agents.length) : null
  return <div
    testId={`sandbox-use-${use.thread_id}`} role="button" tabIndex={0} aria-label={[title, agents].filter(Boolean).join(', ')} onClick={onOpen} onKeyDown={onKeys(onOpen)}
    style={{ display: 'flex', alignItems: 'center', minHeight: 32, gap: 4, paddingLeft: 12, paddingRight: 12, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.05) }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 } }}
  >
    <Label color={t.text} size={13} lineHeight={18} truncate style={{ flexShrink: 1, minWidth: 0 }}>{title}</Label>
    {agents && <Label color={t.textSecondary} size={13} lineHeight={18} style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{`· ${agents}`}</Label>}
  </div>
}

function RowMenu({ item, name }: { item: KeptSandbox; name: string }) {
  const thread = threadOfListed(item)
  // A deletion that waits for work it can't save is asked for again here, to delete it without.
  if (item.prepared ? item.state === 'deleting' : !thread) return null
  const sleep = thread && canSleepListed(item)
  return <Menu align="end" minWidth={190} testId={`sandbox-row-menu-${item.box_id}`} trigger={(shown) => <IconButton icon={N.ellipsis} label={`Actions for ${name}`} active={shown} />}>
    {sleep && <MenuItem id="sandbox-sleep" testId="sandbox-menu-sleep" icon={N.moon} label="Sleep now" onSelect={() => void sleepSandbox(thread)} />}
    {sleep && <MenuSeparator />}
    <MenuItem id="sandbox-delete" testId="sandbox-menu-delete" icon={N.trash} label="Delete…" destructive onSelect={() => (item.prepared ? askDeletePrepared(item) : void askDeleteSandbox(thread!, item))} />
  </Menu>
}
