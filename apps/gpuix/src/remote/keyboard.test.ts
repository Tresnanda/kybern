import { afterEach, expect, test } from 'bun:test'
import { setKeyPlatform } from '../platform/keys.ts'
import { takesShortcut } from './keyboard.ts'
import type { Stream, StreamView } from './stream/stream.ts'

let restore: (() => void) | null = null
afterEach(() => { restore?.(); restore = null })
const screen = (view: Partial<StreamView> = {}) => {
  const sent: string[] = []
  return { sent, stream: { view: { phase: 'live', mine: false, ...view }, press: (key: string) => { sent.push(key) } } as unknown as Stream }
}
const key = (name: string, modifiers: Record<string, boolean> = { ctrl: true }) => ({ key: name, modifiers }) as never

test('off macOS Ctrl shortcuts go to the screen that has the keyboard, but the ones that lead away stay', () => {
  restore = setKeyPlatform('linux')
  const { sent, stream } = screen()
  for (const name of ['k', 'w', 'left']) expect(takesShortcut(key(name), stream)).toBe(true)
  expect(sent).toEqual(['k', 'w', 'ArrowLeft'])
  for (const one of [key('1'), key('9'), key('tab'), key('k', { alt: true }), key('k', {})]) expect(takesShortcut(one, stream)).toBe(false)
  expect(takesShortcut(key('k'), null)).toBe(false)
})
test('no shortcut reaches a screen that an agent has, or one that is not there', () => {
  restore = setKeyPlatform('win32')
  const agent = { provider: 'codex', name: 'Codex' }
  expect(takesShortcut(key('w'), screen({ agent }).stream)).toBe(false)
  expect(takesShortcut(key('w'), screen({ agent, mine: true }).stream)).toBe(true)
  expect(takesShortcut(key('w'), screen({ phase: 'reconnecting' }).stream)).toBe(false)
  // Ctrl+. hands the screen back, so it is the app's as long as there is an agent.
  expect(takesShortcut(key('.'), screen({ agent, mine: true }).stream)).toBe(false)
  expect(takesShortcut(key('.'), screen().stream)).toBe(true)
})
test('on a Mac the shortcuts of the app stay its own', () => {
  restore = setKeyPlatform('darwin')
  expect(takesShortcut(key('k', { cmd: true }), screen().stream)).toBe(false)
})
