import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fetchPinned, pinned, repin, signerMatches, WEBVIEW2_BOOTSTRAPPER } from './webview2.ts'

test('the bootstrapper is pinned by SHA-256 and size', () => {
  const bytes = new TextEncoder().encode('not the bootstrapper')
  expect(pinned(bytes)).toMatchObject({ ok: false, size: bytes.length })
  const pin = { sha256: pinned(bytes).sha256, size: bytes.length }
  expect(pinned(bytes, pin).ok).toBe(true)
  expect(pinned(new Uint8Array([...bytes, 0]), pin).ok).toBe(false)
  expect(WEBVIEW2_BOOTSTRAPPER.sha256).toMatch(/^[0-9a-f]{64}$/)
})

test("only a valid signature by Microsoft Corporation from a Microsoft Code Signing PCA passes", () => {
  const subject = 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US'
  const issuer = 'CN=Microsoft Code Signing PCA 2024, O=Microsoft Corporation, L=Redmond, S=Washington, C=US'
  expect(signerMatches(`Valid|${subject}|${issuer}\r\n`)).toBe(true)
  // What Get-AuthenticodeSignature reports for the pinned bootstrapper on windows-2022.
  expect(signerMatches(`Valid|${subject}|CN=Microsoft Code Signing PCA 2024, O=Microsoft Corporation, C=US`)).toBe(true)
  expect(signerMatches(`Valid|${subject}|CN=Microsoft Code Signing PCA 2024, O=Microsoft Corporation, C=US, OU=x`)).toBe(false)
  expect(signerMatches(`Valid|${subject}|CN=Microsoft Code Signing PCA, O=Microsoft Corporation, L=Redmond, S=Washington, C=US`)).toBe(true)
  expect(signerMatches(`HashMismatch|${subject}|${issuer}`)).toBe(false)
  expect(signerMatches(`Valid|CN=Microsoft Corporation Fake, O=Microsoft Corporation, L=Redmond, S=Washington, C=US|${issuer}`)).toBe(false)
  expect(signerMatches(`Valid|${subject}|CN=Evil CA, O=Microsoft Corporation`)).toBe(false)
  expect(signerMatches(`Valid|${subject}`)).toBe(false)
})


test('the hosted copy is used first and Microsoft only when it is missing or wrong', async () => {
  const good = new TextEncoder().encode('the pinned bootstrapper')
  const pin = { sha256: pinned(good).sha256, size: good.length }
  const asked: string[] = []
  const serve = (files: Record<string, Uint8Array | number>) => (async (url: string) => {
    asked.push(url)
    const file = files[url]
    if (file === undefined) throw Error('offline')
    return typeof file === 'number' ? new Response(null, { status: file }) : new Response(file)
  }) as unknown as typeof fetch

  expect((await fetchPinned(['hosted', 'microsoft'], pin, serve({ hosted: good, microsoft: good }))).url).toBe('hosted')
  expect(asked).toEqual(['hosted'])
  expect((await fetchPinned(['hosted', 'microsoft'], pin, serve({ hosted: 404, microsoft: good }))).url).toBe('microsoft')
  expect((await fetchPinned(['hosted', 'microsoft'], pin, serve({ hosted: new Uint8Array([1]), microsoft: good }))).url).toBe('microsoft')
  // Microsoft replaced the file and the hosted copy is missing: the build stops and names both.
  const failed = fetchPinned(['hosted', 'microsoft'], pin, serve({ hosted: 404, microsoft: new Uint8Array([2]) }))
  await expect(failed).rejects.toThrow(/hosted: HTTP 404\n  microsoft: SHA-256 [0-9a-f]{64}, 1 bytes/)
  await expect(fetchPinned(['hosted'], pin, serve({}))).rejects.toThrow(/hosted: offline/)
})

test('the watcher re-pins exactly the WEBVIEW2_BOOTSTRAPPER line', () => {
  const source = readFileSync(new URL('./webview2.ts', import.meta.url), 'utf8')
  const pin = { sha256: 'ab'.repeat(32), size: 2_001_234 }
  const next = repin(source, pin)
  expect(next).toContain(`export const WEBVIEW2_BOOTSTRAPPER = { sha256: '${'ab'.repeat(32)}', size: 2_001_234 }`)
  expect(next.split('\n').filter((line, i) => line !== source.split('\n')[i])).toHaveLength(1)
  expect(repin(next, WEBVIEW2_BOOTSTRAPPER)).toBe(source)
})
