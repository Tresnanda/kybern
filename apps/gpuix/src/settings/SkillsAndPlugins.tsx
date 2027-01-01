// Settings › Skills and plugins: two lists that are copied between machines the same way, behind one switch beside the title.
import { useSyncExternalStore } from 'react'
import { Segmented } from '../kit/Segmented.tsx'
import { Plugins, PluginsHeaderAction } from '../plugins/Plugins.tsx'
import { Skills } from '../skills/Skills.tsx'

type Kind = 'skills' | 'plugins'
let kind: Kind = 'skills'
const listeners = new Set<() => void>()
const useKind = () => useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => kind)
const show = (next: Kind) => { kind = next; for (const listener of listeners) listener() }

export function SkillsHeaderAction() {
  const shown = useKind()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
    {shown === 'plugins' && <PluginsHeaderAction />}
    <Segmented testId="skills-kind" aria-label="Show" value={shown} options={[{ value: 'skills', label: 'Skills' }, { value: 'plugins', label: 'Plugins' }]} onChange={(value) => show(value as Kind)} />
  </div>
}

export function SkillsAndPlugins() {
  return useKind() === 'skills' ? <Skills key="skills" /> : <Plugins key="plugins" />
}
