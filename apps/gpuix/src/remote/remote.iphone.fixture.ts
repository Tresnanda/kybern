// An iPhone at a sandbox service, for the scenes of `remote.shots.ts`: what its machine lists of it once it was added.
// `REMOTE_IPHONE=full` has no Mac free.
import { machineHub } from '../machines/index.ts'
import type { Phone } from './model.ts'
import { getRemote, setRemote } from './store.ts'

const SIZE = { width: 402, height: 874 }
export const cloudPhone = (id: string, name: string, box: string, more: Partial<Phone> = {}): Phone => ({ id, name, system: 'ios', version: 'iOS 27.0', place: { id: box, name: box, sandbox: true, asleep: true, price: '$1.20 an hour' }, on: false, size: SIZE, ...more })
const FULL = { message: 'no_capacity', data: { problem: { kind: 'offline', subject: 'sandbox_no_capacity', title: 'No Mac is free at instabox right now', hint: 'Try again in a few minutes.', detail: '503 no_capacity' } } }

export function addedIphone(box: string) {
  const id = `${machineHub().localMachineId ?? 'here'}/box:${box}`, full = process.env.REMOTE_IPHONE === 'full'
  const screen = { size: SIZE, mine: false }
  setTimeout(() => setRemote({
    phones: [...getRemote().phones, cloudPhone(id, 'iPhone', 'iphone-1', full ? { problem: FULL } : { starts: true })],
    phoneScreens: { ...getRemote().phoneScreens, [id]: full ? { ...screen, phase: 'failed', error: FULL } : { ...screen, phase: 'starting' } },
  }), 100)
}
