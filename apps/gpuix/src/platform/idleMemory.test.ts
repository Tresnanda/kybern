// One file: the window-state bridge installs once per process.
import { expect, test } from 'bun:test'
import { hasWindowStateEvents, installWindowState, onWindowStateChange } from '../native/windowState.ts'


let deliver: ((error: Error | null) => void) | null = null
const order: string[] = []

test('window-state events: none without the callback; one install, acknowledged before listeners', () => {
  expect(installWindowState({})).toBe(false)
  expect(hasWindowStateEvents()).toBe(false)
  const renderer = {
    setWindowStateCallback(callback: (error: Error | null) => void) { deliver = callback },
    acknowledgeWindowState() { order.push('ack') },
  }
  const stop = onWindowStateChange(() => order.push('listener'))
  try {
    expect(installWindowState(renderer)).toBe(true)
    expect(hasWindowStateEvents()).toBe(true)
    // Listeners hear once at install, so pollers can stop polling.
    expect(order).toEqual(['listener'])
    deliver!(null)
    expect(order).toEqual(['listener', 'ack', 'listener'])
    // A second renderer does not replace the first callback.
    expect(installWindowState({ setWindowStateCallback() { throw Error('replaced') } })).toBe(true)
  } finally { stop() }
  deliver!(null)
  expect(order.at(-1)).toBe('ack')
})

