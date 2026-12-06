#!/usr/bin/env node
// The release's daemon and CLI archives, built ahead of the tag.
//
// dist-cache.yml runs .github/workflows/dist-archives.yml on every main push:
// the same `dist build` the release would run, for every dist target, kept as
// the workflow artifact `prebuilt-<target>` (the archive, its .sha256, dist's
// manifest for that target and prebuilt.json). The tag's release runs the same
// workflow, which restores that artifact for the tagged commit instead of
// compiling, and builds the target itself whenever there is none.
//
//   cache-key                 the hash that keys the Cargo dependency cache:
//                             the lockfile, manifests, profile, toolchain and
//                             dist version, without the workspace version, so a
//                             version bump keeps every dependency warm
//   record --target T --version X.Y.Z --tag vX.Y.Z --dist-version D --dir target/distrib
//                             write prebuilt.json beside a fresh build
//   restore --target T --version X.Y.Z --tag vX.Y.Z --dist-version D --dir target/distrib
//                             find this commit's prebuilt archive (waiting for
//                             a prebuild still running), verify it and copy it
//                             into --dir; prints `restored=true|false` and the
//                             reason to $GITHUB_OUTPUT. A miss is not an error:
//                             the caller builds the target instead.
//
// Only archives built by this repository's own push, schedule or dispatch runs
// of dist-cache.yml for exactly this commit count (a tag accepts main's runs
// only), never a pull request's, and only when prebuilt.json names the same
// commit, target, tag, version and dist version and the archive matches its
// checksum. dist-binaries.mjs --version then runs both binaries.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WORKFLOW = 'dist-cache.yml'
export const artifactName = target => `prebuilt-${target}`
export const archiveName = target => `kybern-${target}.${target.includes('windows') ? 'zip' : 'tar.xz'}`
export const manifestName = target => `${target}-dist-manifest.json`
const TRUSTED_EVENTS = new Set(['push', 'schedule', 'workflow_dispatch'])

/** Cargo.lock without the version lines of the workspace's own packages (they all move with every release). */
export function normalizeLock(text, ownPackage = name => name.startsWith('kybern')) {
  const out = []
  let own = false
  for (const line of text.split('\n')) {
    const name = line.match(/^name = "([^"]+)"$/)
    if (name) own = ownPackage(name[1])
    else if (own && /^version = "/.test(line)) continue
    else if (line === '') own = false
    out.push(line)
  }
  return out.join('\n')
}

/** The root Cargo.toml without [workspace.package]'s version: the profile and dependencies still count. */
export const normalizeManifest = text => text.replace(/^version = "[^"]*"\n/m, '')

export function cacheKey(root) {
  const read = file => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')
  const hash = createHash('sha256')
  const part = (name, text) => hash.update(`${name}\0${text}\0`)
  part('Cargo.toml', normalizeManifest(read('Cargo.toml')))
  part('Cargo.lock', normalizeLock(read('Cargo.lock')))
  for (const crate of readdirSync(join(root, 'crates')).sort()) {
    const manifest = join('crates', crate, 'Cargo.toml')
    if (existsSync(join(root, manifest))) part(manifest, read(manifest))
  }
  for (const file of ['rust-toolchain.toml', '.cargo/config.toml', 'dist-workspace.toml']) part(file, read(file))
  return hash.digest('hex').slice(0, 20)
}

/** dist-cache.yml runs of this repository whose archives may ship for `sha`, newest first. */
export function trustedRuns(runs, { sha, repo, branches }) {
  return runs
    .filter(run => run.head_sha === sha && TRUSTED_EVENTS.has(run.event) && branches.includes(run.head_branch)
      && run.head_repository?.full_name === repo && run.repository?.full_name === repo)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
}

/** Why a downloaded prebuilt archive may not ship, or '' when it may. */
export function rejectReason(meta, want, files) {
  for (const field of ['sha', 'target', 'tag', 'version', 'dist_version']) {
    if (meta?.[field] !== want[field]) return `prebuilt.json has ${field} ${JSON.stringify(meta?.[field])}, the release needs ${JSON.stringify(want[field])}`
  }
  if (!files.archive) return `no ${archiveName(want.target)}`
  if (!files.checksum) return `no ${archiveName(want.target)}.sha256`
  if (files.checksum !== files.archive) return `${archiveName(want.target)} does not match its .sha256`
  if (meta.archive_sha256 !== files.archive) return `${archiveName(want.target)} is not the archive prebuilt.json recorded`
  if (files.manifestTag !== want.tag) return `dist's manifest announces ${JSON.stringify(files.manifestTag)}, not ${want.tag}`
  return ''
}

/** A prebuild job for `target` that has ended, so its run will upload no more for it. */
export const targetJobDone = (jobs, target) =>
  jobs.some(job => job.status === 'completed' && new RegExp(`\\(${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`).test(job.name))

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

function options() {
  const out = {}
  const argv = process.argv.slice(3)
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, '')] = argv[i + 1]
  return out
}

function setOutput(values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n')
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines}\n`)
  console.log(lines)
}

function want(opts) {
  const { target, tag, version } = opts
  if (!target || !version || !tag?.endsWith(`v${version}`) || !opts['dist-version'] || !opts.dir || !/^[0-9a-f]{40}$/.test(process.env.GITHUB_SHA ?? '')) {
    throw new Error('needs --target, --version X.Y.Z, --tag …vX.Y.Z, --dist-version and --dir, with GITHUB_SHA set')
  }
  return { sha: process.env.GITHUB_SHA, target, tag, version, dist_version: opts['dist-version'] }
}

function record(opts) {
  const expected = want(opts)
  const dir = resolve(opts.dir)
  const archive = join(dir, archiveName(expected.target))
  const meta = { ...expected, archive_sha256: sha256(archive), run_id: process.env.GITHUB_RUN_ID, runner: `${process.env.RUNNER_OS}-${process.env.RUNNER_ARCH}`, built_at: new Date().toISOString() }
  writeFileSync(join(dir, 'prebuilt.json'), `${JSON.stringify(meta, null, 2)}\n`)
  console.log(JSON.stringify(meta, null, 2))
}

async function restore(opts) {
  const expected = want(opts)
  const { GITHUB_REPOSITORY: repo, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName } = process.env
  // A tag ships only what main built; a dry run on a branch may use that branch's dispatched prebuild.
  const branches = refType === 'tag' ? ['main'] : [...new Set(['main', refName])]
  const api = endpoint => JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }))
  const deadline = Date.now() + Number(opts['wait-minutes'] ?? 30) * 60_000
  const miss = reason => {
    console.log(`::notice title=Building ${expected.target}::${reason}; building it now.`)
    setOutput({ restored: 'false' })
  }

  let found
  let last = ''
  for (;;) {
    let note
    try {
      const runs = trustedRuns(api(`repos/${repo}/actions/workflows/${WORKFLOW}/runs?head_sha=${expected.sha}&per_page=50`).workflow_runs, { sha: expected.sha, repo, branches })
      for (const run of runs) {
        const artifact = api(`repos/${repo}/actions/runs/${run.id}/artifacts?name=${artifactName(expected.target)}&per_page=10`).artifacts.find(a => !a.expired)
        if (artifact) { found = { run, artifact }; break }
      }
      if (found) break
      const pending = []
      for (const run of runs.filter(run => run.status !== 'completed')) {
        if (!targetJobDone(api(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`).jobs, expected.target)) pending.push(run)
      }
      if (!runs.length) return miss(`${WORKFLOW} has no run for ${expected.sha} on ${branches.join(' or ')}`)
      if (!pending.length) return miss(`${WORKFLOW} ran for ${expected.sha} (run ${runs.map(run => run.id).join(', ')}) but left no ${artifactName(expected.target)}`)
      note = `Waiting for ${WORKFLOW} run ${pending[0].id} to prebuild ${expected.target}.`
    } catch (error) {
      note = `GitHub did not answer (${String(error.message).split('\n')[0]}); trying again.`
    }
    if (note !== last) console.log(note)
    last = note
    if (Date.now() >= deadline) return miss(`no ${artifactName(expected.target)} after ${opts['wait-minutes'] ?? 30} minutes`)
    await new Promise(done => setTimeout(done, 15_000))
  }

  const scratch = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'prebuilt-'))
  try {
    try {
      execFileSync('gh', ['run', 'download', String(found.run.id), '--repo', repo, '--name', artifactName(expected.target), '--dir', scratch], { stdio: 'inherit', timeout: 10 * 60_000 })
    } catch (error) {
      return miss(`run ${found.run.id}'s ${artifactName(expected.target)} did not download (${String(error.message).split('\n')[0]})`)
    }
    const at = name => join(scratch, name)
    const archive = archiveName(expected.target)
    let meta, manifestTag
    try { meta = JSON.parse(readFileSync(at('prebuilt.json'), 'utf8')) } catch { meta = undefined }
    try { manifestTag = JSON.parse(readFileSync(at(manifestName(expected.target)), 'utf8')).announcement_tag } catch { manifestTag = undefined }
    const files = {
      archive: existsSync(at(archive)) ? sha256(at(archive)) : '',
      checksum: existsSync(at(`${archive}.sha256`)) ? readFileSync(at(`${archive}.sha256`), 'utf8').trim().split(/\s+/)[0].toLowerCase() : '',
      manifestTag,
    }
    const reason = rejectReason(meta, expected, files)
    if (reason) return miss(`run ${found.run.id}'s ${artifactName(expected.target)} cannot ship: ${reason}`)
    const dir = resolve(opts.dir)
    mkdirSync(dir, { recursive: true })
    for (const name of [archive, `${archive}.sha256`, manifestName(expected.target)]) copyFileSync(at(name), join(dir, name))
    console.log(`Restored ${archive} (sha256 ${files.archive}) from ${WORKFLOW} run ${found.run.html_url}, built ${meta.built_at} for ${expected.sha}.`)
    setOutput({ restored: 'true', run: found.run.id })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function main() {
  const command = process.argv[2]
  if (command === 'cache-key') console.log(cacheKey(resolve(fileURLToPath(import.meta.url), '../..')))
  else if (command === 'record') record(options())
  else if (command === 'restore') await restore(options())
  else throw new Error('usage: dist-prebuilt.mjs cache-key | record … | restore …')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
