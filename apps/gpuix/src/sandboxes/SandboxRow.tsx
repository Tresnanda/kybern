// One sandbox on the Sandboxes page: what it is, what it does and what it cost this month. It opens in place to who uses it: each
// of the person's threads with the logo of its harness, never an agent by itself. One that couldn't be made says why.
import { useRef, useState } from 'react'
import { sandboxSpendFigure } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import { canSleepListed, listedName, listedPlace, listedWord, sandboxAgentCount, sandboxNeedsYou, sandboxShort, spokenUse } from '../../../../packages/kybern-client/src/sandboxList.ts'
import { sandboxServiceName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { describeSandboxProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { renamedProject } from '../../../../packages/kybern-client/src/projectName.ts'
import { SANDBOX_AHEAD_FEATURE, type SandboxUse } from '../../../../packages/kybern-client/src/types.ts'
import { infoOf, primaryId } from '../accounts/store.ts'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Tabular } from '../kit/Tabular.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Collapse } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { problemProps } from '../problems/props.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { askDeleteSandbox, askDeleteUnused, renameSandbox, retryAhead, sleepSandbox, threadOfListed } from './actions.ts'
import type { KeptSandbox } from './list.ts'
import { ServiceTile } from './ServiceTile.tsx'

/** The row menu's button. */
const MENU = 28
const TILE = 32
const GAP = 12
/** Amounts, and how many agents, end left of the menu. */
const TRAILING = 12 + MENU + 8
/** The rows that are open, while the app runs: going to a thread and back finds them as they were. */
const opened = new Set<string>()
const onKeys = (act: () => void) => (e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') act() }

export function SandboxRow({ item, gutter, first }: { item: KeptSandbox; gutter: number; first: boolean }) {
  const t = useTheme()
  const { box_id, used_by, machineId, problem } = item
  const [open, setOpen] = useState(opened.has(box_id))
  const [renaming, setRenaming] = useState(false)
  const used = used_by.length > 0
  const button = used && !renaming
  const toggle = () => { if (open) opened.delete(box_id); else opened.add(box_id); setOpen(!open) }
  const name = listedName(item)
  const word = listedWord(item)
  const amount = sandboxSpendFigure(item.cost)
  const place = listedPlace(item)
  const focus = { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 }
  return <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: gutter, paddingRight: gutter }}>
    {!first && <div style={{ height: 1, marginLeft: 12, marginRight: 12, marginTop: 4, marginBottom: 4, backgroundColor: t.border }} />}
    <div style={{ position: 'relative' }}>
      <div
        testId={`sandbox-row-${box_id}`} aria-label={[name, word, `${amount} this month`, sandboxServiceName(item.service), place].filter(Boolean).join(', ')}
        {...(button ? { role: 'button', tabIndex: 0, onClick: toggle, onKeyDown: onKeys(toggle), 'aria-expanded': open } : { role: 'group' })}
        style={{ display: 'flex', alignItems: 'center', gap: GAP, minHeight: 56, paddingLeft: 12, paddingRight: TRAILING, borderRadius: 12, ...(button ? { cursor: 'pointer', hover: { backgroundColor: ink(t, 0.05) }, focusVisible: focus } : {}) }}
      >
        <ServiceTile service={item.service} size={TILE} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
          {renaming ? <NameField name={name} onDone={(next) => { setRenaming(false); if (next) void renameSandbox(item, next) }} /> : <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Label color={t.text} size={14} lineHeight={20} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{name}</Label>
            {used && <Chevron open={open} size={12} color={t.textSecondary} />}
          </div>}
          {place && <Label color={t.textSecondary} size={13} lineHeight={18} truncate>{place}</Label>}
        </div>
        <Label color={sandboxNeedsYou(item.state) ? t.text : t.textSecondary} size={13} lineHeight={18} style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{word}</Label>
        <div testId={`sandbox-row-cost-${box_id}`} style={{ display: 'flex', justifyContent: 'flex-end', minWidth: 60, flexShrink: 0 }}><Tabular color={t.text} size={13} lineHeight={18}>{sandboxShort(amount)}</Tabular></div>
      </div>
      {/* It lies beside the row's own button, not in it: a press on it must not open the row. */}
      <div style={{ position: 'absolute', right: 12, top: 14, display: 'flex' }}><RowMenu item={item} name={name} onRename={() => setRenaming(true)} /></div>
    </div>
    {problem && <div style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 12 }}>
      <ProblemRow {...problemProps(describeSandboxProblem(problem), { projectId: item.project_id }, `sandbox-row-${box_id}-problem`)} {...retryOr(item)} />
    </div>}
    {used && <Collapse open={open}>
      <div testId={`sandbox-row-${box_id}-open`} style={{ display: 'flex', flexDirection: 'column', paddingLeft: TILE + GAP, paddingBottom: 8 }}>
        {used_by.map((use) => <Use key={use.thread_id} use={use} onOpen={() => openThread(use.thread_id, machineId)} />)}
      </div>
    </Collapse>}
  </div>
}

/** What stopped it may have a fix of its own; trying again is always there beside it. */
function retryOr(item: KeptSandbox) {
  const own = problemProps(describeSandboxProblem(item.problem!), { projectId: item.project_id }).primary
  const again = { label: 'Try again', testId: `sandbox-row-${item.box_id}-again`, onClick: () => void retryAhead(item) }
  return own ? { primary: own, secondary: again } : { primary: again, secondary: undefined }
}

/** The name in its own place, saved by Return or by leaving it. */
function NameField({ name, onDone }: { name: string; onDone: (next: string | null) => void }) {
  const [value, setValue] = useState(name)
  const done = useRef(false)
  const finish = (save: boolean) => { if (done.current) return; done.current = true; onDone(save ? renamedProject(value, name) : null) }
  return <TextField
    testId="sandbox-name" label="Sandbox name" size="sm" width={260} style={{ fontSize: 14 }} autoFocus value={value} onChange={setValue} onSubmit={() => finish(true)} onBlur={() => finish(true)}
    {...{ onKeyDown: (e: { key?: string }) => { if (e.key === 'escape') finish(false) } }}
  />
}

function Use({ use, onOpen }: { use: SandboxUse; onOpen: () => void }) {
  const t = useTheme()
  const agents = use.agents?.length ? sandboxAgentCount(use.agents.length) : null
  return <div
    testId={`sandbox-use-${use.thread_id}`} role="button" tabIndex={0} aria-label={spokenUse(use)} onClick={onOpen} onKeyDown={onKeys(onOpen)}
    style={{ display: 'flex', alignItems: 'center', minHeight: 32, gap: 8, paddingLeft: 12, paddingRight: TRAILING, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.05) }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 } }}
  >
    {/* The sidebar's mark at the sidebar's size. */}
    <ProviderMark kind={use.provider} size={12} />
    <Label color={t.text} size={13} lineHeight={18} truncate style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>{use.title || 'Untitled'}</Label>
    {agents && <Tabular color={t.textSecondary} size={13} lineHeight={18}>{agents}</Tabular>}
  </div>
}

function RowMenu({ item, name, onRename }: { item: KeptSandbox; name: string; onRename: () => void }) {
  const thread = threadOfListed(item)
  // A deletion that waits for work it can't save is asked for again here, to delete it without.
  const unused = item.prepared || item.ahead
  if (unused ? item.state === 'deleting' : !thread) return null
  const renames = !item.prepared && !!infoOf(item.machineId ?? primaryId())?.features?.includes(SANDBOX_AHEAD_FEATURE)
  const sleep = thread && canSleepListed(item)
  return <Menu align="end" minWidth={190} testId={`sandbox-row-menu-${item.box_id}`} trigger={(shown) => <IconButton icon={N.ellipsis} label={`Actions for ${name}`} active={shown} />}>
    {sleep && <MenuItem id="sandbox-sleep" testId="sandbox-menu-sleep" icon={N.moon} label="Sleep now" onSelect={() => void sleepSandbox(thread)} />}
    {renames && <MenuItem id="sandbox-rename" testId="sandbox-menu-rename" icon={N.pencil} label="Rename" onSelect={onRename} />}
    {(sleep || renames) && <MenuSeparator />}
    <MenuItem id="sandbox-delete" testId="sandbox-menu-delete" icon={N.trash} label="Delete…" destructive onSelect={() => (unused ? askDeleteUnused(item) : void askDeleteSandbox(thread!, item))} />
  </Menu>
}
