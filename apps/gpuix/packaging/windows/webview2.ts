// Microsoft's Evergreen WebView2 Runtime bootstrapper for the installer (`scripts/package-windows.ts`,
// `installer.nsi` `InstallWebView2`), kept apart so CI can fetch and check it on its own:
//
//   bun packaging/windows/webview2.ts [--cache <dir>]     fetch (or reuse) the pinned bootstrapper and check it
//   bun packaging/windows/webview2.ts --refresh [--out <dir>]
//                                                         Windows: if Microsoft replaced it, check the new file's
//                                                         signature, save it to <dir> and re-pin this file
//                                                         (.github/workflows/webview2-watch.yml runs it weekly)
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Microsoft's permanent link to the current bootstrapper (`MicrosoftEdgeWebview2Setup.exe`). The file behind it changes. */
export const WEBVIEW2_BOOTSTRAPPER_URL = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703'

/**
 * The bootstrapper every installer carries, pinned by content, so a build is reproducible and never ships a file nobody
 * checked. Builds fetch this exact file from our own `build-deps` release (`hostedBootstrapperUrl`), so Microsoft
 * replacing theirs never breaks a release. The weekly `webview2-watch.yml` uploads a new one there and proposes the new
 * pin; an older bootstrapper is fine to ship, since it downloads the current runtime when it runs.
 */
export const WEBVIEW2_BOOTSTRAPPER = { sha256: '73a3c800e8f46029116bebd78e617a8036510fadb4d09f0285535b6b009ebcac', size: 1_994_464 }

/** The prerelease that holds build inputs (not an app release: no version tag, never `latest`). */
export const BUILD_DEPS_RELEASE = { repo: 'Tresnanda/kybern', tag: 'build-deps' }

/** Its Authenticode signer: Microsoft Corporation, issued by a Microsoft Code Signing PCA. */
export const WEBVIEW2_SIGNER = {
  subject: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
  // The 2024 PCA's name has no L= or S= (seen on windows-2022, 2026-10-26); the older PCAs' do.
  issuer: /^CN=Microsoft Code Signing PCA( \d{4})?, O=Microsoft Corporation(, L=Redmond, S=Washington)?, C=US$/,
}

type Pin = { sha256: string; size: number }

/** SHA-256 and size of a candidate, and whether they are the pinned ones. */
export function pinned(bytes: Uint8Array, pin: Pin = WEBVIEW2_BOOTSTRAPPER) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { sha256, size: bytes.length, ok: sha256 === pin.sha256 && bytes.length === pin.size }
}

/** The file name of a bootstrapper in the cache and on the `build-deps` release, named by its hash. */
export function bootstrapperName(pin: Pin = WEBVIEW2_BOOTSTRAPPER) {
  return `MicrosoftEdgeWebview2Setup-${pin.sha256.slice(0, 16)}.exe`
}

export function hostedBootstrapperUrl(pin: Pin = WEBVIEW2_BOOTSTRAPPER, release = BUILD_DEPS_RELEASE) {
  return `https://github.com/${release.repo}/releases/download/${release.tag}/${bootstrapperName(pin)}`
}

/**
 * The pinned bytes from the first source that has them: our hosted copy, then Microsoft's link (which only matches
 * until Microsoft replaces the file). Throws, naming what each source returned, when none does.
 */
export async function fetchPinned(sources: string[], pin: Pin = WEBVIEW2_BOOTSTRAPPER, get: typeof fetch = fetch) {
  const misses: string[] = []
  for (const url of sources) {
    try {
      const response = await get(url)
      if (!response.ok) { misses.push(`${url}: HTTP ${response.status}`); continue }
      const bytes = new Uint8Array(await response.arrayBuffer())
      const check = pinned(bytes, pin)
      if (check.ok) return { bytes, url }
      misses.push(`${url}: SHA-256 ${check.sha256}, ${check.size} bytes`)
    } catch (e) {
      misses.push(`${url}: ${e instanceof Error ? e.message : e}`)
    }
  }
  throw Error(`No source has the pinned WebView2 bootstrapper (SHA-256 ${pin.sha256}, ${pin.size} bytes):\n  ${misses.join('\n  ')}\n`
    + `Upload it to the ${BUILD_DEPS_RELEASE.tag} release as ${bootstrapperName(pin)}, or run the WebView2 watch workflow (webview2-watch.yml)`)
}

/** This file's source with `WEBVIEW2_BOOTSTRAPPER` set to `pin`. */
export function repin(source: string, pin: Pin) {
  const line = /^export const WEBVIEW2_BOOTSTRAPPER = \{ sha256: '[0-9a-f]{64}', size: [0-9_]+ \}$/m
  if (!line.test(source)) throw Error('WEBVIEW2_BOOTSTRAPPER is not in the expected one-line form')
  const size = String(pin.size).replace(/\B(?=(\d{3})+$)/g, '_')
  return source.replace(line, `export const WEBVIEW2_BOOTSTRAPPER = { sha256: '${pin.sha256}', size: ${size} }`)
}

/** Whether `Get-AuthenticodeSignature` output (`status|subject|issuer`) is a valid Microsoft signature. */
export function signerMatches(output: string, signer = WEBVIEW2_SIGNER) {
  const [status, subject, issuer] = output.trim().split('|')
  return status === 'Valid' && subject === signer.subject && !!issuer && signer.issuer.test(issuer)
}

/** Where a checked bootstrapper is kept between builds, named by its hash. */
export function defaultCache(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env, home = os.homedir()) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = platform === 'win32' ? env.LOCALAPPDATA || p.join(home, 'AppData', 'Local')
    : platform === 'darwin' ? p.join(home, 'Library', 'Caches') : env.XDG_CACHE_HOME || p.join(home, '.cache')
  return p.join(base, 'kybern-gpuix-packaging')
}

function signature(file: string) {
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replaceAll("'", "''")}'; Write-Output ("{0}|{1}|{2}" -f $s.Status, $s.SignerCertificate.Subject, $s.SignerCertificate.Issuer)`
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
}

/**
 * The pinned bootstrapper (about 2 MB; it downloads the runtime), for machines without the runtime. Microsoft's
 * redistribution terms allow shipping it. `given` is a copy to use; otherwise the cached copy, else a download into the
 * cache from our `build-deps` release, else from Microsoft. Its SHA-256 and size must be the pinned ones, always; on
 * Windows (`verify`) its Authenticode signature must also be valid and Microsoft's. Returns the checked file.
 */
export async function webView2Bootstrapper({ given, verify, cache = defaultCache() }: { given?: string; verify: boolean; cache?: string }): Promise<string> {
  const cached = path.join(cache, bootstrapperName())
  let file = given ? path.resolve(given) : cached
  if (!given && !(existsSync(cached) && pinned(readFileSync(cached)).ok)) {
    const { bytes, url } = await fetchPinned([hostedBootstrapperUrl(), WEBVIEW2_BOOTSTRAPPER_URL])
    console.log(`WebView2 bootstrapper downloaded from ${url}`)
    mkdirSync(cache, { recursive: true })
    writeFileSync(`${cached}.part`, bytes)
    renameSync(`${cached}.part`, cached)
    file = cached
  }
  const check = pinned(readFileSync(file))
  if (!check.ok) throw Error(`${file} is not the pinned WebView2 bootstrapper (SHA-256 ${check.sha256}, ${check.size} bytes; pinned ${WEBVIEW2_BOOTSTRAPPER.sha256})`)
  if (verify) {
    const output = signature(file)
    if (!signerMatches(output)) throw Error(`${file} is not signed by Microsoft (${output.trim()})`)
  }
  console.log(`WebView2 bootstrapper: ${file} (${check.size} bytes, SHA-256 ${check.sha256})`)
  return file
}

/**
 * Saves Microsoft's current bootstrapper to `out` and reports it (`GITHUB_OUTPUT` too). When it is not the pinned one
 * (Windows only), its signature must be Microsoft's, and this file is re-pinned to it.
 */
async function refresh(out: string) {
  const report = (values: Record<string, string>) => {
    for (const [key, value] of Object.entries(values)) console.log(`${key}=${value}`)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''))
  }
  const response = await fetch(WEBVIEW2_BOOTSTRAPPER_URL)
  if (!response.ok) throw Error(`Could not download the WebView2 bootstrapper (${response.status})`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const check = pinned(bytes)
  const pin = { sha256: check.sha256, size: check.size }
  mkdirSync(out, { recursive: true })
  const file = path.join(out, bootstrapperName(pin))
  writeFileSync(file, bytes)
  if (!check.ok) {
    if (process.platform !== 'win32') throw Error('Microsoft replaced the bootstrapper; re-pin it on Windows: the signature check needs Get-AuthenticodeSignature')
    const output = signature(file)
    if (!signerMatches(output)) throw Error(`The download is not signed by Microsoft (${output.trim()})`)
    console.log(`signed: ${output.trim()}`)
    const source = new URL(import.meta.url)
    writeFileSync(source, repin(readFileSync(source, 'utf8'), pin))
  }
  report({ changed: String(!check.ok), sha256: pin.sha256, size: String(pin.size), file, previous: WEBVIEW2_BOOTSTRAPPER.sha256 })
}

if (import.meta.main) {
  const flag = (name: string) => { const at = process.argv.indexOf(name); return at >= 0 ? process.argv[at + 1] : undefined }
  if (process.argv.includes('--refresh')) await refresh(flag('--out') ?? os.tmpdir())
  else await webView2Bootstrapper({ verify: process.platform === 'win32', cache: flag('--cache') ?? defaultCache() })
}
