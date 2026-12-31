// Why there is no phone to show, each with the one thing that fixes it. What runs by itself has a loader and no button.
import { ProblemState } from '../kit/Problem.tsx'
import { REMOTE_ICONS } from './icons.ts'
import { namesPlaces, type Need, type PhoneView } from './model.ts'
import { newAndroid } from './PhoneBar.tsx'
import { ScreenState } from './Screen.tsx'
import { fixHost, useRemote } from './store.ts'

const NEEDS: Record<Need, { title: string; body: (on: string) => string; action: string }> = {
  xcode: { title: 'Install Xcode to use iPhones', body: (on) => `Get it from the App Store${on}, then open it once.`, action: 'Open App Store' },
  ios: { title: 'Install iOS to start an iPhone', body: (on) => `The download${on} is several gigabytes.`, action: 'Install iOS' },
  android: { title: 'Install Android tools to use an emulator', body: (on) => `They come with Android Studio${on}.`, action: 'Get Android Studio' },
}
const icon = REMOTE_ICONS.phone
const sandbox = { label: 'New Android sandbox', onClick: newAndroid }

export function PhoneSetup({ view }: { view: Exclude<PhoneView, { show: 'phone' }> }) {
  const { phones, hosts } = useRemote()
  const on = 'host' in view && namesPlaces(phones, hosts) ? ` on ${view.host.name}` : ''
  switch (view.show) {
    case 'need': {
      const { title, body, action } = NEEDS[view.need], { id, progress } = view.host
      return progress !== undefined && view.need === 'ios'
        ? <ScreenState testId="phone-need" icon={icon} title={`Installing iOS${on}`} body={progress} busy />
        : <ScreenState testId="phone-need" icon={icon} title={title} body={body(on)} action={{ label: action, onClick: () => fixHost(id, view.need) }} />
    }
    case 'installing': return <ScreenState testId="phone-installing" icon={icon} title={`Setting up phones${on}`} body="Only the first time." busy />
    case 'failed': return <ProblemState testId="phone-failed" tone="neutral" icon="alert" title={`Phones couldn’t be set up${on}`} body="Check the internet connection, then try again." primary={{ label: 'Try again', onClick: () => fixHost(view.host.id) }} detail={view.host.detail} />
    case 'looking': return <ScreenState testId="phone-looking" icon={icon} title="Looking for phones" busy />
    case 'offline': return <ScreenState testId="phone-offline" icon={icon} title={`${view.host.name} is offline`} body="Its phones show up when it’s back." action={sandbox} />
    case 'none': return <ScreenState testId="phone-none" icon={icon} title="No phones" body="iPhones run on a Mac with Xcode, Android in a sandbox." action={sandbox} />
  }
}
