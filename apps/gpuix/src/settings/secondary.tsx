import { problemSentence } from '../problems/sentence.ts'
import { notifications } from '../native/notifications.ts'
import type { BackgroundSettings } from '../../../../packages/kybern-client/src/types.ts'
import { useTheme } from '../ui.tsx'
import { CountPop } from '../tasks/CountPop.tsx'
import { More, Row, Section } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { Switch } from '../kit/Switch.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { useResource } from './resource.ts'

const FIELDS: { key: keyof Omit<BackgroundSettings, 'save_power_on_battery'>; title: string; description?: string; unit: string; step: number }[] = [
  { key: 'session_idle_minutes', title: 'Stop idle agents after', description: 'The next message starts them again.', unit: 'min', step: 5 },
  { key: 'max_idle_sessions', title: 'Most idle agents kept ready', unit: '', step: 1 },
  { key: 'terminal_idle_minutes', title: 'Close idle terminals after', description: 'Only ones with no tab open and nothing running.', unit: 'min', step: 5 },
  { key: 'daemon_idle_exit_minutes', title: 'Stop Kybern’s background service after', description: 'Keep this off if you use the CLI or other devices.', unit: 'min', step: 5 },
]

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function Background() {
  const t = useTheme()
  const { settings } = useSettings()
  const activity = useResource('daemon.activity', {})
  if (!settings) return null
  const update = (patch: Partial<BackgroundSettings>) => void updateSettings({ background: { ...latestSettings()!.background, ...patch } })
  const row = (field: typeof FIELDS[number]) => <Row key={field.key} title={field.title} {...(field.description ? { description: field.description } : {})}><NumberField label={field.title} value={settings.background[field.key]} unit={field.unit} step={field.step} onCommit={(value) => update({ [field.key]: value })} /></Row>
  const now = activity.data
  const running = now ? `${counted(now.live_sessions, 'agent', 'agents')} open, ${now.idle_sessions} idle · ${counted(now.terminals, 'terminal', 'terminals')}` : undefined
  return <Section title="Background" note={activity.error ? problemSentence(activity.error, { action: 'read what is running' }) : running}>
    {row(FIELDS[0]!)}
    <Row title="Save power on battery" description="Stops idle agents after a minute and holds updates until you plug in."><Switch aria-label="Save power on battery" checked={settings.background.save_power_on_battery} onCheckedChange={(save_power_on_battery) => update({ save_power_on_battery })} /></Row>
    <More title="Advanced" testId="settings-background-advanced" holds={FIELDS.slice(1).map((field) => field.title)}>{FIELDS.slice(1).map(row)}</More>
  </Section>
}

export { Accounts } from './Accounts.tsx'

export { ComputerUse as Computer } from './Computer.tsx'
