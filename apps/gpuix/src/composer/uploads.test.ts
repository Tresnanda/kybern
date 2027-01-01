import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openSource, type UploadSource } from './uploadSource.ts'
import { createUploads, type Landed, type UploadTarget } from './uploads.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'kybern-uploads-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const file = (name: string, text = name) => { const at = path.join(dir, name); writeFileSync(at, text); return at }
const read = async (source: UploadSource) => Buffer.concat(await Array.fromAsync(source.stream()))

/** An upload queue whose machine answers when the test says so. */
function harness() {
  const landed: [string, Landed][] = [], refused: string[] = []
  const calls: { name: string; target: UploadTarget; signal: AbortSignal; arrive: () => void; fail: (error: Error) => void }[] = []
  const uploads = createUploads({
    send: (source, target, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
      calls.push({ name: source.name, target, signal, arrive: () => resolve({ id: `asset-${source.name}`, name: source.name, media_type: source.mediaType, size: source.size }), fail: reject })
    }),
    land: (key, item) => { landed.push([key, item]) },
    refuse: (_key, message) => { refused.push(message) },
  })
  const until = async (check: () => boolean) => { while (!check()) await new Promise((resolve) => setImmediate(resolve)) }
  return { uploads, landed, refused, calls, until }
}

test('a folder arrives packed under its own name, and one too big says so', async () => {
  const folder = path.join(dir, 'designs')
  mkdirSync(path.join(folder, 'icons'), { recursive: true })
  writeFileSync(path.join(folder, 'icons', 'a.svg'), '<svg/>')
  writeFileSync(path.join(folder, '.env'), 'A=1')
  const source = await openSource(folder)
  expect(source.name).toBe('designs.tar.gz')
  const inside = await new Bun.Archive(await read(source)).files()
  expect([...inside.keys()].sort()).toEqual(['designs/.env', 'designs/icons/a.svg'])
  expect(await inside.get('designs/icons/a.svg')!.text()).toBe('<svg/>')
  // Sparse: the size counts, not the disk.
  const { openSync, ftruncateSync, closeSync } = await import('node:fs')
  const fd = openSync(path.join(dir, 'film.mov'), 'w'); ftruncateSync(fd, 50 * 1024 * 1024 + 1); closeSync(fd)
  await expect(openSource(path.join(dir, 'film.mov'))).rejects.toThrow('film.mov is larger than 50 MB.')
})

test('a failed file waits to be tried again, and the ones after it still go', async () => {
  const { uploads, landed, calls, until } = harness()
  void uploads.addFiles('main:thread:1', [file('one.txt'), file('two.txt')], { machineId: 'm', machine: 'fedora' })
  await until(() => calls.length === 1)
  calls[0]!.fail(new TypeError('fetch failed'))
  await until(() => calls.length === 2)
  calls[1]!.arrive()
  await until(() => landed.length === 1)
  expect(uploads.of('main:thread:1').map((u) => [u.name, u.error?.split('.')[0]])).toEqual([['one.txt', 'fedora is offline']])
  uploads.retry('main:thread:1', uploads.of('main:thread:1')[0]!.id, { machineId: 'm', machine: 'fedora' })
  await until(() => calls.length === 3)
  calls[2]!.arrive()
  await until(() => landed.length === 2)
  expect(landed.map(([key, item]) => [key, item.name, item.machine])).toEqual([['main:thread:1', 'two.txt', 'm'], ['main:thread:1', 'one.txt', 'm']])
  expect(uploads.of('main:thread:1')).toEqual([])
})

test('files that found their machine away go by themselves once it is back', async () => {
  const { uploads, landed, calls, until } = harness()
  void uploads.addFiles('k', [file('one.txt'), file('two.txt')], { machine: 'fedora' })
  for (const n of [0, 1]) { await until(() => calls.length === n + 1); calls[n]!.fail(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })) }
  await until(() => uploads.of('k').every((u) => u.waits))
  void uploads.resume('k', { machine: 'fedora' })
  for (const n of [2, 3]) { await until(() => calls.length === n + 1); calls[n]!.arrive() }
  await until(() => landed.length === 2)
  expect(landed.map(([, item]) => item.name)).toEqual(['one.txt', 'two.txt'])
})

test('a cancelled file never lands, nor does one that still waited for its turn', async () => {
  const { uploads, landed, calls, until } = harness()
  const done = uploads.addFiles('k', [file('a.txt'), file('b.txt'), file('c.txt')], {})
  await until(() => calls.length === 1)
  const [a, b] = uploads.of('k')
  uploads.cancel('k', b!.id)
  uploads.cancel('k', a!.id)
  expect(calls[0]!.signal.aborted).toBe(true)
  await until(() => calls.length === 2)
  calls[1]!.arrive()
  await done
  expect(calls.map((call) => call.name)).toEqual(['a.txt', 'c.txt'])
  expect(landed.map(([, item]) => item.name)).toEqual(['c.txt'])
})
