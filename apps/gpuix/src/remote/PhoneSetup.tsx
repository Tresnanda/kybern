// Why there is no phone to show, each with the one thing that fixes it. What runs by itself has a loader and no button.
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { Button } from '../kit/Button.tsx'
import { ProblemState } from '../kit/Problem.tsx'
import { latestSettings, updateSettings, useSettings, useSettingsConnection } from '../settings/store.ts'
import { getClient } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { PHONES_FEATURE } from '../../../../packages/kybern-client/src/types.ts'
import { REMOTE_ICONS } from './icons.ts'
import { namesPlaces, type Need, type PhoneView } from './model.ts'
import { newAndroid } from './PhoneBar.tsx'
import { ScreenState } from './Screen.tsx'
import { fixHost, useRemote } from './store.ts'

const NEEDS: Record<Need, { title: string; body: (on: string) => string; action: string }> = {
  xcode: { title: 'Install Xcode to use iPhones', body: (on) => `Get it from the App Store${on}, then open it once.`, action: 'Open App Store' },
  xcode_setup: { title: 'Open Xcode to finish its setup', body: (on) => `iPhones need its license and its parts${on}.`, action: 'Open Xcode' },
  ios: { title: 'Install iOS to start an iPhone', body: (on) => `The download${on} is several gigabytes.`, action: 'Install iOS' },
  android: { title: 'Install Android tools to use an emulator', body: (on) => `They come with Android Studio${on}.`, action: 'Get Android Studio' },
  emulator: { title: 'Create a virtual phone to use an emulator', body: (on) => `It’s under Device Manager in Android Studio${on}.`, action: 'Show how' },
}
const icon = REMOTE_ICONS.phone
const sandbox = { label: 'New Android sandbox', onClick: newAndroid }

export function PhoneSetup({ view, iphone }: { view: Exclude<PhoneView, { show: 'phone' }>; iphone?: (() => void) | undefined }) {
  const other = iphone && { label: 'New iPhone sandbox', onClick: iphone }
  const { phones, hosts } = useRemote()
  const on = 'host' in view && namesPlaces(phones, hosts) ? ` on ${view.host.name}` : ''
  switch (view.show) {
    case 'need': {
      const { title, body, action } = NEEDS[view.need], { id, progress, problem } = view.host
      if (problem && view.need === 'ios' && progress === undefined) return <Failed error={problem} retry={() => fixHost(id, 'ios')} />
      return progress !== undefined && view.need === 'ios'
        ? <ScreenState testId="phone-need" icon={icon} title={`Installing iOS${on}`} body={progress || undefined} busy />
        : <ScreenState testId="phone-need" icon={icon} title={title} body={body(on)} action={{ label: action, onClick: () => fixHost(id, view.need) }} />
    }
    case 'installing': return <ScreenState testId="phone-installing" icon={icon} title={`Setting up phones${on}`} body="Only the first time." busy />
    case 'failed': return <Failed error={view.host.problem} title={`Phones couldn’t be set up${on}`} retry={() => fixHost(view.host.id)} />
    case 'looking': return <ScreenState testId="phone-looking" icon={icon} title="Looking for phones" busy />
    case 'offline': return <ScreenState testId="phone-offline" icon={icon} title={`${view.host.name} is offline`} body="Its phones show up when it’s back." action={sandbox} other={other} />
    case 'none': return <ScreenState testId="phone-none" icon={icon} title="No phones" body="They come with Xcode on a Mac or with Android Studio." action={sandbox} other={other} />
  }
}

function Failed({ error, title, retry }: { error: unknown; title?: string; retry: () => void }) {
  const said = describeProblem(error, { action: 'set up phones' })
  return <ProblemState testId="phone-failed" tone="neutral" icon="alert" title={title ?? said.title} body={said.body} primary={{ label: 'Try again', onClick: retry }} detail={said.detail} />
}

/** Asked once, below the first phone somebody looks at. Until then agents may not use any. */
export function AgentsQuestion() {
  const t = useTheme()
  useSettingsConnection()
  const { settings } = useSettings()
  if (!settings || settings.phones?.agents !== undefined || !getClient()?.info?.features?.includes(PHONES_FEATURE)) return null
  const answer = (agents: boolean) => () => void updateSettings({ phones: { ...latestSettings()?.phones, agents } })
  return <div testId="phone-agents" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, flexShrink: 0, paddingLeft: 16, paddingRight: 12, paddingTop: 10, paddingBottom: 10, borderTopWidth: 1, borderColor: ink(t, 0.08) }}>
    <Label color={t.text} size={13} lineHeight={20} style={{ flexGrow: 1 }}>Let agents use phones?</Label>
    <div style={{ display: 'flex', gap: 8 }}>
      <Button testId="phone-agents-no" size="sm" onClick={answer(false)}>Don’t allow</Button>
      <Button testId="phone-agents-yes" size="sm" variant="primary" onClick={answer(true)}>Allow</Button>
    </div>
  </div>
}
