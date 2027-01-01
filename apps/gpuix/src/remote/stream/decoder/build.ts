// Builds `h264.wasm`, the decoder of remote screens where the web view has none of its own (Linux: Kybern's WPE WebKit is built
// without media):
//
//   bun src/remote/stream/decoder/build.ts [--sdk <dir>] [--check]     from apps/gpuix; writes the module and `h264.json`
//
// The decoder is h264bsd, the one from Android (Apache-2.0, `LICENSE`), as tinyh264 keeps it: Constrained Baseline, which is all the
// engine sends. Its source is one pinned commit, checked by the hash of its files. The toolchain is the pinned wasi-sdk release that
// `ui/engine/wasm/build.ts` uses too. The same inputs give the same bytes, and `--check` fails unless the committed files are the result.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const here = import.meta.dir
const COMMIT = '524a702b6d98f8b9271238fdda9a064a1e6861e7'
const SOURCES = '13639e1bca2ec32182ab0d9a125d507a403a01c1809e1ee22c0c86b1901ea28e'
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

async function run(command: string, args: string[]) {
  const child = Bun.spawn([command, ...args], { stdout: 'inherit', stderr: 'inherit' })
  if ((await child.exited) !== 0) throw new Error(`${path.basename(command)} failed`)
}

async function sources(dir: string): Promise<string> {
  const response = await fetch(`https://codeload.github.com/udevbe/tinyh264/tar.gz/${COMMIT}`)
  if (!response.ok) throw new Error(`h264bsd: HTTP ${response.status}`)
  const archive = path.join(dir, 'source.tar.gz')
  writeFileSync(archive, new Uint8Array(await response.arrayBuffer()))
  await run('tar', ['-xzf', archive, '-C', dir, '--strip-components=1'])
  const native = path.join(dir, 'native')
  const hash = sha256(readdirSync(native).sort().map((file) => `${file} ${sha256(readFileSync(path.join(native, file)))}\n`).join(''))
  if (hash !== SOURCES) throw new Error(`These aren't the pinned sources of h264bsd: ${hash}`)
  return native
}

const SDK = 'wasi-sdk-34'
const ARCHIVES: Record<string, [name: string, sha256: string]> = {
  'linux-x64': ['wasi-sdk-34.0-x86_64-linux', 'b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4'],
  'linux-arm64': ['wasi-sdk-34.0-arm64-linux', 'f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971'],
  'darwin-arm64': ['wasi-sdk-34.0-arm64-macos', '9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9'],
}
async function toolchain(dir: string): Promise<string> {
  const archive = ARCHIVES[`${process.platform}-${process.arch}`]
  if (!archive) throw new Error(`No pinned ${SDK} for ${process.platform}-${process.arch}`)
  const root = path.join(dir, archive[0])
  if (existsSync(path.join(root, 'bin/clang'))) return root
  mkdirSync(dir, { recursive: true })
  const response = await fetch(`https://github.com/WebAssembly/wasi-sdk/releases/download/${SDK}/${archive[0]}.tar.gz`)
  if (!response.ok) throw new Error(`${archive[0]}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer()), file = `${root}.tar.gz`
  if (sha256(bytes) !== archive[1]) throw new Error(`${archive[0]} is not the pinned file`)
  writeFileSync(file, bytes)
  await run('tar', ['-xzf', file, '-C', dir])
  rmSync(file)
  return root
}

const at = process.argv.indexOf('--sdk'), check = process.argv.includes('--check')
const sdk = await toolchain(path.resolve(at > 0 ? process.argv[at + 1]! : path.join(tmpdir(), 'kybern-wasi-sdk')))
const dir = mkdtempSync(path.join(tmpdir(), 'kybern-h264-'))
try {
  const native = await sources(dir), out = path.join(dir, 'h264.wasm')
  const files = readdirSync(native).filter((file) => file.endsWith('.c')).sort().map((file) => path.join(native, file))
  await run(path.join(sdk, 'bin/clang'), ['--target=wasm32-wasip1', '-mexec-model=reactor', '-O3', '-flto', '-w', '-DNDEBUG', '-fno-strict-aliasing', `-I${native}`, ...files, path.join(here, 'h264.c'),
    '-Wl,--gc-sections,--strip-all,--stack-first,-z,stack-size=262144', '-o', out])
  const bytes = readFileSync(out)
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
  if (imports.length) throw new Error(`The module imports ${imports.map((one) => `${one.module}.${one.name}`).join(', ')}`)
  const lock = `${JSON.stringify({ toolchain: SDK, source: COMMIT, wrapper: sha256(readFileSync(path.join(here, 'h264.c'), 'utf8').replaceAll('\r\n', '\n')), wasm: sha256(bytes) }, null, 2)}\n`
  if (check) {
    if (!readFileSync(path.join(here, 'h264.wasm')).equals(bytes) || readFileSync(path.join(here, 'h264.json'), 'utf8').replaceAll('\r\n', '\n') !== lock) throw new Error('The committed module is not what its sources build. Run this without --check and commit both files.')
  } else {
    writeFileSync(path.join(here, 'h264.wasm'), bytes)
    writeFileSync(path.join(here, 'h264.json'), lock)
  }
  console.log(`h264.wasm: ${bytes.length} bytes`)
} finally { rmSync(dir, { recursive: true, force: true }) }
