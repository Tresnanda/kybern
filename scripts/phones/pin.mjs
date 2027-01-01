#!/usr/bin/env node
// Writes `crates/kybern-daemon/src/phones/helpers.json`: every package that the phone helpers need, each with its version and npm's
// SHA-512 of it. Kybern installs exactly these and checks each one.
//
//   node scripts/phones/pin.mjs expo-device-hub@0.26.1 agent-device@0.22.0
//
// A new version of a helper can speak differently: run the checks in `docs/design/phones.md` before it is committed.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const wanted = process.argv.slice(2)
if (wanted.length !== 2) throw new Error('name both helpers with their versions')
const folder = mkdtempSync(path.join(tmpdir(), 'kybern-phone-pins-'))
try {
  writeFileSync(path.join(folder, 'package.json'), '{"private":true}')
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-fund', '--no-audit', ...wanted], { cwd: folder, stdio: 'inherit' })
  const lock = JSON.parse(readFileSync(path.join(folder, 'package-lock.json'), 'utf8'))
  const runs = (names, ours) => !names || names.some((name) => ours.includes(name))
  const packages = Object.entries(lock.packages)
    // Kybern's own systems. The emulation layers of `sharp` are for none of them.
    .filter(([at, one]) => at && !/wasm32|@emnapi/.test(at) && !one.libc?.every?.((name) => name === 'musl') && !/musl/.test(at))
    .filter(([, one]) => runs(one.os, ['darwin', 'linux', 'win32']) && runs(one.cpu, ['x64', 'arm64']))
    .map(([at, { version, resolved, integrity, os, cpu, license }]) => {
      if (!integrity?.startsWith('sha512-') || !resolved.startsWith('https://registry.npmjs.org/')) throw new Error(`${at} can't be checked`)
      return { at, version, url: resolved, sha512: integrity.slice('sha512-'.length), ...(os ? { os: os[0] } : {}), ...(cpu ? { cpu: cpu[0] } : {}), license }
    })
  writeFileSync(path.join(import.meta.dirname, '../../crates/kybern-daemon/src/phones/helpers.json'), `[\n${packages.map((one) => `  ${JSON.stringify(one)}`).join(',\n')}\n]\n`)
  console.log(`${packages.length} packages`)
} finally {
  rmSync(folder, { recursive: true, force: true })
}
