// `scripts/install-{mac,linux}-gpuix.sh` without `--version` install the newest stable release, never a Dev build. The real
// scripts run with a `curl` that answers the releases list and notes what would be downloaded, then stops them.
import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

let root = ''
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

const asset = (version: string, file: string) => ({ browser_download_url: `https://github.com/Tresnanda/kybern/releases/download/v${version}/${file}` })
/** As GitHub lists them: newest first, prereleases included, one stable release whose files are not uploaded yet. */
const releases = (file: (version: string) => string) => [
  { tag_name: 'v0.38.0', prerelease: false, assets: [] },
  ...Array.from({ length: 12 }, (_, n) => ({ tag_name: `v0.38.0-dev.${12 - n}`, prerelease: true, assets: [asset(`0.38.0-dev.${12 - n}`, file(`0.38.0-dev.${12 - n}`))] })),
  ...['0.37.0', '0.36.1'].map(version => ({ tag_name: `v${version}`, prerelease: false, assets: [asset(version, file(version))] })),
]

function downloaded(script: string, args: string[], system: string, machine: string, file: (version: string) => string) {
  root = mkdtempSync(path.join(tmpdir(), 'kybern-install-'))
  const bin = path.join(root, 'bin'), list = path.join(root, 'releases.json'), log = path.join(root, 'log')
  mkdirSync(bin)
  writeFileSync(list, JSON.stringify(releases(file), null, 2))
  const command = (name: string, body: string) => { writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(bin, name), 0o755) }
  command('uname', `[ "$1" = -m ] && echo ${machine} || echo ${system}`)
  // Like GitHub, the list holds no more releases than `per_page`.
  command('curl', `for url; do :; done\ncase "$url" in\n  *per_page=*) "${process.execPath}" -e 'const n=Number(process.argv[2].split("per_page=")[1]);console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).slice(0,n),null,2))' "${list}" "$url" ;;\n  *) echo "$url" >> "${log}"; exit 22 ;;\nesac`)
  Bun.spawnSync(['sh', path.join(import.meta.dir, '../../../../scripts', script), ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, KYBERN_APP_DIR: root }, stdout: 'pipe', stderr: 'pipe' })
  return readFileSync(log, 'utf8').trim()
}

test.skipIf(process.platform === 'win32')('the macOS script takes the newest stable release that has the archive', () => {
  expect(downloaded('install-mac-gpuix.sh', [], 'Darwin', 'arm64', version => `kybern-gpuix_${version}_aarch64.app.tar.gz`)).toEndWith('/v0.37.0/kybern-gpuix_0.37.0_aarch64.app.tar.gz')
})
test.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('the Linux script takes the newest stable release that has the package', () => {
  expect(downloaded('install-linux-gpuix.sh', ['--appimage'], 'Linux', 'x86_64', version => `kybern-gpuix_${version}_x86_64.AppImage`)).toEndWith('/v0.37.0/kybern-gpuix_0.37.0_x86_64.AppImage')
})
