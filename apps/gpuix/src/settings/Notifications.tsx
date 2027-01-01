// Settings › General › Notifications (desktop `SettingsScreen.tsx` `Notifications` and
// `NotificationSettings`): the daemon's agent-notification switch, and access
// to system notifications: macOS for the packaged app, the toast and freedesktop services elsewhere (`native/notifications.ts`).
import { toastProblem } from '../problems/toast.ts'
import { useEffect, useState } from 'react'
import { notifications, type NotificationStatus } from '../native/notifications.ts'
import { toast } from '../shell/toasts.tsx'
import { Row, Section } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { updateSettings, useSettings } from './store.ts'

export function Notifications() {
  const { settings } = useSettings()
  const [permission, setPermission] = useState<NotificationStatus>('not-determined')
  const [busy, setBusy] = useState(false)
  useEffect(() => { let active = true; void notifications.status().then(value => { if (active) setPermission(value) }).catch(() => { if (active) setPermission('unsupported') }); return () => { active = false } }, [])
  const test = async () => {
    setBusy(true)
    try {
      const state = await notifications.requestPermission()
      setPermission(state)
      if (state === 'granted' && !await notifications.post({ id: `settings-test-${Date.now()}`, title: 'Kybern', body: "Notifications are ready. You'll hear when an agent needs you." })) throw Error('Check notification access in system settings and try again.')
    } catch (e) { toastProblem(e, { action: 'send the notification' }) }
    finally { setBusy(false) }
  }
  const description = permission === 'denied' ? 'Allow Kybern notifications in system settings, then try again.' : permission === 'unsupported' ? 'Not available on this system. Alerts still show in Kybern.' : 'Enable access to receive alerts outside Kybern.'
  return <Section title="Notifications">
    <Row title="Notify when an agent finishes, fails or needs you" shared="notifications"><Switch aria-label="Notify when an agent finishes, fails or needs you" testId="settings-notifications" checked={settings?.notifications ?? false} onCheckedChange={(notifications) => void updateSettings({ notifications })} /></Row>
    {/* Only while the system keeps the alerts from showing. */}
    {settings?.notifications && permission !== 'granted' && <Row title="Notification access" description={description}>{permission !== 'unsupported' && <Button testId="settings-notification-access" disabled={busy} onClick={() => void test()}>Enable notifications</Button>}</Row>}
  </Section>
}
