import { AccountsHeaderAction } from './Accounts.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { useGpuix } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { accent, accentActive, resting, restingIcon, ROW } from '../sidebar/rowStyle.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { S } from './glyphs.ts'
import { getNav, setNav } from '../nav/store.ts'
import { Label, REDUCED_MOTION, useMaterial, useTheme } from '../ui.tsx'
import { enterTransform } from '../motion/kit.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { SectionEnter, settingsOverlayOwnsEscape } from './controls.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Button } from '../kit/Button.tsx'
import { refreshSettings, useSettings, useSettingsConnection } from './store.ts'
import { aimAt, SettingsLayer, SettingsList, type SettingsTarget } from './anchor.ts'
import { findSettings, type SettingEntry } from './searchIndex.ts'
import { toastProblem } from '../problems/toast.ts'
import { General, Agents, Delegation } from './primary.tsx'
import { Accounts, Computer, Background } from './secondary.tsx'
import { Tools, ToolsHeaderAction } from './Tools.tsx'
import { Appearance } from './Appearance.tsx'
import { About } from './About.tsx'
import { Storage } from './Storage.tsx'
import { Projects, ProjectsHeaderAction } from './Projects.tsx'
import { Machines, MachinesHeaderAction } from './Machines.tsx'
import { SkillsAndPlugins, SkillsHeaderAction } from './SkillsAndPlugins.tsx'
import { Sandboxes } from './Sandboxes.tsx'
import { useSandboxesOn } from '../sandboxes/store.ts'
import { RowValue } from './type.tsx'

export const TABS = [
  ['general', 'General', N.settings, 'default agent permissions worktree titles close done inactive archive notifications alerts access notes preview files editor open in'],
  ['appearance', 'Appearance', N.sun, 'theme light dark system translucent glass window solid opacity blur sidebar one list flat boring group threads by project interface size zoom advanced content surface reset'],
  ['agents', 'Agents', S.terminal, 'agent providers harness install add updates version claude codex grok cursor opencode pi omp profiles compaction compact idle cache auto-compact threshold acp registry agent client protocol goose antigravity gemini local command api key questions deadline answer'],
  ['delegation', 'Delegation', S.delegation, 'coordinator delegated agents limit depth autonomy plan models research implementation review design test push pull requests context refresh tools'],
  ['accounts', 'Accounts', N.users, 'login sign in out email plan default project color work personal machines limit switch automatically share'],
  ['integrations', 'Tools', S.mcp, 'mcp servers connectors integrations gateway sign in oauth found authentication'],
  ['skills', 'Skills and plugins', S.plugin, 'skills skill.md plugins packages marketplaces extensions claude codex agents grok cursor opencode pi omp copy sync machines different missing replace folders'],
  ['projects', 'Projects', N.folder, 'project settle idle archive stop dev server port process worktree disk space build output clean target node_modules'],
  ['sandboxes', 'Sandboxes', N.sandboxes, 'cloud sandbox boat instabox service api key sign in github run threads remote'],
  ['computer', 'Computer use', S.cursor, 'cuadriver agent-desktop driver screen accessibility recording cursor apps'],
  ['machines', 'Machines', N.laptop, 'network connect github account anywhere approval tailscale tailnet add code pair paired devices phone tablet qr ipad iphone android remote ssh status version update pause remove glyph clipboard'],
  ['storage', 'Memory and storage', S.storage, 'background activity memory idle agents warm shells terminals daemon battery power disk space database size vacuum compact images files reclaim'],
  ['about', 'About', N.info, 'version update track daemon protocol host data folder cli path terminal command'],
] as const
export type Tab = typeof TABS[number][0]
/** Pages that became part of another one. Links, and the `section` an error from a daemon names, may still use the old name. */
const MOVED: Record<string, Tab> = { tools: 'integrations', notifications: 'general', plugins: 'skills', devices: 'machines', background: 'storage' }
export const tabNamed = (name: string): Tab => TABS.find((tab) => tab[0] === name)?.[0] ?? MOVED[name] ?? 'general'
let lastTab: Tab = 'general'
/** A setting stands under its page's name: the row's padding, its icon and the gap. */
const RESULT_INSET = 8 + 16 + 8
const tabListeners = new Set<() => void>()
/** The save failure already shown, so reopening Settings doesn't show it again. */
let toasted: unknown = null
/** Open Settings on `tab`, scrolled to `section` when given (a `<Section>`'s stable id, or the title of a section or row; `anchor.ts`). */
export function openSettings({ tab, section }: { tab: Tab; section?: SettingsTarget }) {
 aimAt(section ?? null)
 lastTab = tab;
 for (const listener of tabListeners) listener()
 if (!getNav().settingsOpen) setNav({ settingsOpen: true })
}
export const openSettingsTab = (tab: Tab) => openSettings({ tab })
const GROUPS: { label: string; ids: Tab[] }[] = [{ label: 'Personal', ids: ['general', 'appearance'] }, { label: 'Coding', ids: ['agents', 'delegation', 'accounts', 'integrations', 'skills', 'projects', 'sandboxes', 'computer'] }, { label: 'System', ids: ['machines', 'storage', 'about'] }]

export function SettingsScreen() {
  const t = useTheme()
  const fills = useMaterial()
  const { renderer } = useGpuix()
  const [previousFocus] = useState(() => renderer?.getFocusedElementId?.())
  const [tab, setTab] = useState<Tab>(lastTab)
  const [query, setQuery] = useState('')
  // Keep pointer navigation batched with its local keyboard/search state.
  // External rail/menu entries notify this mounted screen, or seed lastTab.
  useEffect(() => {
    const changed = () => { setTab(lastTab); setQuery(''); setPointerSwitch(false) }
    tabListeners.add(changed)
    return () => { tabListeners.delete(changed) }
  }, [])
  const [keyboard, setKeyboard] = useState(false)
  // A tab chosen by pointer rises in (heading and first section, `settings-section-in`); the keyboard, search and links from elsewhere show it at once.
  const [pointerSwitch, setPointerSwitch] = useState(false)
  const sectionEnter = useMemo(() => { let n = 0; return { play: pointerSwitch, next: () => n++ } }, [tab, pointerSwitch])
  const { settings, error } = useSettings()
  useSettingsConnection()
  // A failed save goes back to the saved value and says so in a toast: a line above the list would push the page down.
  const saveError = error?.action === 'read the settings' ? null : error
  useEffect(() => { if (saveError && saveError !== toasted) { toasted = saveError; toastProblem(saveError.error, { action: saveError.action, id: 'settings-save' }) } }, [saveError])
  const listNode = useRef<PublicInstance | null>(null)
  const [layer, setLayer] = useState<PublicInstance | null>(null)
  useEffect(() => {
    return () => { if (previousFocus != null) queueMicrotask(() => renderer?.focusElement?.(previousFocus)) }
  }, [renderer, previousFocus])
  const select = (next: Tab, key = false) => { openSettingsTab(next); setKeyboard(key); setPointerSwitch(!key && next !== tab); setQuery('') }
  // A page that is already open and scrolled starts again from its top, to land on the setting.
  const [jump, setJump] = useState(0)
  const openSetting = (setting: SettingEntry, key = false) => { openSettings({ tab: setting.tab, section: setting.title }); setJump((n) => n + 1); setKeyboard(key); setPointerSwitch(false); setQuery('') }
  const close = (fromKeyboard = false) => setNav({ settingsOpen: false, keyboardNav: fromKeyboard, panelInstant: fromKeyboard })
  const current = TABS.find((item) => item[0] === tab)!
  const sandboxes = useSandboxesOn()
  const text = query.trim().toLowerCase()
  const search = useMemo(() => findSettings(query), [query])
  const matches = TABS.filter((item) => (item[0] !== 'sandboxes' || sandboxes) && (`${item[1]} ${item[3]}`.toLowerCase().includes(text) || search.found.some((setting) => setting.tab === item[0])))
  const submit = () => {
    const page = matches.find((item) => item[1].toLowerCase().startsWith(text)) ?? (search.best ? null : matches[0])
    if (page) select(page[0], true)
    else if (search.best) openSetting(search.best, true)
  }
  const rows: ({ group: string } | { item: typeof TABS[number] } | { setting: SettingEntry })[] = []
  for (const group of GROUPS) {
    const items = matches.filter((item) => group.ids.includes(item[0]))
    if (items.length) { rows.push({ group: group.label }); for (const item of items) rows.push({ item }, ...search.found.filter((setting) => setting.tab === item[0]).map((setting) => ({ setting }))) }
  }
  let offset = 0
  let pillTop = -1
  for (const row of rows) {
    if ('group' in row) offset += offset ? 14 : 0
    else if ('item' in row) { if (row.item[0] === tab) pillTop = offset; offset += 30 }
  }
  const content = tab === 'general' ? <General /> : tab === 'appearance' ? <Appearance /> : tab === 'agents' ? <Agents /> : tab === 'delegation' ? <Delegation /> : tab === 'sandboxes' ? (sandboxes ? <Sandboxes /> : null) : tab === 'about' ? <About /> : tab === 'storage' ? <><Background /><Storage /></> : tab === 'projects' ? <Projects /> : tab === 'accounts' ? <Accounts /> : tab === 'machines' ? <Machines /> : tab === 'integrations' ? <Tools /> : tab === 'skills' ? <SkillsAndPlugins /> : <Computer />
  return <div testId="page-settings" onKeyDown={(e) => { if (e.key === 'tab' && settingsOverlayOwnsEscape()) e.preventDefault() /* Tab navigation is the window default; an open overlay keeps it */; if (e.key === 'escape' && !settingsOverlayOwnsEscape()) { if (query) setQuery(''); else close(true) } }} style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'column', width: 256, flexShrink: 0, paddingLeft: 8, paddingRight: 8, paddingTop: 10, paddingBottom: 12, backgroundColor: fills.sidebar, borderTopLeftRadius: 12, borderBottomLeftRadius: 12, borderRightWidth: 1, borderColor: t.frameEdge }}>
      <div testId="settings-back" tabIndex={0} autoFocus onClick={() => close()} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') close(true) }} style={{ ...ROW, hover: { backgroundColor: accent(t) } }}><Icon source={N.arrowLeft} size={16} color={restingIcon(t)} /><Label color={resting(t)} size={14} lineHeight={21}>Back</Label></div>
      <div style={{ display: 'flex', paddingTop: 6, paddingBottom: 12 }}><SearchField testId="settings-search" label="Search settings" placeholder="Search" value={query} onChange={setQuery} width="100%" onSubmit={submit} onKeyDown={(e) => { if (e.key === 'escape' && !settingsOverlayOwnsEscape()) { if (query) setQuery(''); else close(true) } }} /></div>
      <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', ...(query ? { flexGrow: 1, flexShrink: 1, minHeight: 0, overflowY: 'scroll' as const } : {}) }}>
        {/* `t-tabs` (250 ms smooth-out): the pill sits in the first row's slot and is moved by paint (`paintTransform` translation); the keyboard moves it at once. */}
        {!query && pillTop >= 0 && <div paintTransform={PATCHED_NATIVE ? { initial: false, animate: { translateY: pillTop }, transition: { duration: keyboard || REDUCED_MOTION ? 0 : DURATION.fast, ease: [...EASE.smoothOut] }, retain: true } : undefined} style={{ position: 'absolute', left: 0, right: 0, top: PATCHED_NATIVE ? 0 : pillTop, height: 30, borderRadius: 8, backgroundColor: accentActive(t), pointerEvents: 'none' }} />}
        {rows.map((row, i) => 'group' in row ? <div key={row.group} style={{ height: rows.indexOf(row) === 0 ? 0 : 14 }} /> : 'setting' in row ? <div key={`${row.setting.tab}:${row.setting.title}`} testId="settings-result" tabIndex={0} aria-label={row.setting.title} onClick={() => openSetting(row.setting)} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openSetting(row.setting, true) }} style={{ ...ROW, paddingLeft: RESULT_INSET, hover: { backgroundColor: accent(t) } }}><Label color={t.textSecondary} size={13} lineHeight={18} truncate>{row.setting.title}</Label></div> : <div key={row.item[0]} testId={`settings-tab-${row.item[0]}`} tabIndex={0} aria-label={row.item[1]} onClick={() => select(row.item[0])} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') select(row.item[0], true) }} style={{ ...ROW, position: 'relative', ...(text && i > 0 && !('group' in rows[i - 1]!) ? { marginTop: 8 } : {}), hover: { backgroundColor: row.item[0] === tab ? 'transparent' : accent(t) } }}><Icon source={row.item[2]} size={16} color={row.item[0] === tab ? t.text : restingIcon(t)} /><Label color={row.item[0] === tab ? t.text : resting(t)} size={14} lineHeight={21}>{row.item[1]}</Label></div>)}
        {!matches.length && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4, padding: 8 }}><RowValue>{`No settings match “${query}”.`}</RowValue><Button testId="settings-clear-search" variant="ghost" size="sm" onClick={() => setQuery('')}>Clear search</Button></div>}
      </div>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 }}>
      {error && !saveError && <div style={{ padding: 16 }}><ProblemLine error={error.error} action={error.action} retry={() => void refreshSettings()} testId="settings-problem" /></div>}
      <SettingsLayer.Provider value={layer}><SettingsList.Provider value={listNode}><SectionEnter.Provider value={sectionEnter}><virtual-list key={`${tab}:${jump}`} ref={listNode} testId="settings-content" style={{ flexGrow: 1, minHeight: 0 }}>
        <div key="heading" paintTransform={pointerSwitch ? enterTransform('section') : undefined} style={{ display: 'flex', justifyContent: 'center', width: '100%', paddingTop: 24, paddingBottom: 26, paddingLeft: 40, paddingRight: 40 }}><div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 680, gap: 9, position: 'relative' }}><div style={{display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:16}}><Label color={t.text} size={22} lineHeight={28} weight={600} style={{ paddingLeft: 16 }}>{current[1]}</Label>{tab === 'accounts' && <AccountsHeaderAction/>}{tab === 'integrations' && <ToolsHeaderAction/>}{tab === 'skills' && <SkillsHeaderAction/>}{tab === 'projects' && <ProjectsHeaderAction/>}{tab === 'machines' && <MachinesHeaderAction/>}</div></div></div>
        {!settings && <div key="loading" style={{ padding: 40 }}><Label color={t.textSecondary}>Reading settings…</Label></div>}
        {settings && content}
        <div key="bottom" style={{ height: 64 }} />
      </virtual-list></SectionEnter.Provider></SettingsList.Provider></SettingsLayer.Provider>
      <div ref={setLayer} style={{ position: 'absolute', width: 0, height: 0 }} />
    </div>
  </div>
}

