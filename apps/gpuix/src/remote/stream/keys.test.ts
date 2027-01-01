// The keyboard of `page.html`, with what a web view on Windows tells of each key.
import { expect, test } from 'bun:test'
import pageText from './page.html' with { type: 'text' }

const source = /\/\/ ---- the keyboard[\s\S]*?(?=\/\/ ---- the clipboard)/.exec(pageText as unknown as string)![0]

function keyboard() {
  const typed: string[] = [], handlers: Record<string, (event: unknown) => void> = {}
  const keys = { value: '', addEventListener: (type: string, handler: (event: unknown) => void) => { handlers[type] = handler } }
  const record = (type: number, _code = 0, value = 0) => { if (type === 8) typed.push(String.fromCodePoint(value)) }
  const given = { keys, record, MAC: false, WINDOWS: true, NAMES_ONLY: false, takesInput: () => true, state: { live: true }, watch: false, tell() {}, say() {}, input: (act: () => void) => act(), window: { addEventListener() {} }, document: {} }
  new Function(...Object.keys(given), source)(...Object.values(given))
  return {
    typed,
    /** `text`: the characters that Windows makes of the key, which come into the field unless the page keeps the key to itself. */
    key(key: string, text: string, graph = false) {
      let kept = false
      handlers.keydown!({ key, code: '', getModifierState: () => graph, preventDefault() { kept = true } })
      if (!kept && text) { keys.value += text; handlers.input!({}) }
      handlers.keyup!({ key, code: '' })
    },
  }
}

test('a dead key and the letter after it are one character, and the next letter is itself', () => {
  const { key, typed } = keyboard()
  for (const [name, text] of [['Dead', ''], ['e', 'é'], ['a', 'a'], ['Dead', ''], [' ', '´'], ['Dead', ''], ['Shift', ''], ['E', 'É'], ['Dead', ''], ['x', '´x']] as const) key(name, text)
  expect(typed.join('')).toBe('éa´É´x')
})

test('a character of AltGr goes as itself, also after a dead key', () => {
  const { key, typed } = keyboard()
  for (const [name, text] of [['AltGraph', ''], ['@', '@'], ['Dead', ''], ['AltGraph', ''], ['€', '´€']] as const) key(name, text, true)
  expect(typed.join('')).toBe('@´€')
})
