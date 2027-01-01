import { afterEach, expect, spyOn, test } from 'bun:test'
import { webHost } from '../../native/webview.ts'
import { openStream } from './stream.ts'

const spies = [spyOn(webHost, 'createScreen').mockReturnValue(1), spyOn(webHost, 'destroy').mockImplementation(() => {})]
afterEach(() => spies.forEach((spy) => spy.mockClear()))

test('a machine that is connected again gets its screen at once, and not after the pause', async () => {
  let away = true, tries = 0
  const stream = openStream('screen:test', { async open() { tries++; if (away) throw new Error('away'); return { url: 'http://127.0.0.1:9/s', close() {} } } }, { changed() {}, dropped() {}, control() {} }, { name: 'Desktop' })
  try {
    // The second try is the one without a pause. The third waits.
    while (tries < 2) await Bun.sleep(1)
    await Bun.sleep(0)
    away = false
    stream.hurry()
    expect(tries).toBe(3)
    // It is on its way, so there is nothing to hurry.
    stream.hurry()
    expect(tries).toBe(3)
    while (!spies[0]!.mock.calls.length) await Bun.sleep(1)
  } finally { stream.close() }
})
