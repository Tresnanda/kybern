import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// `full` adds the macOS test legs, which pull requests and ordinary main pushes skip (macOS still runs
// clippy there): manual runs, stable version bumps (the release gate,
// scripts/check-release-ci.mjs, requires them) and changes to CI itself run them.
// `engine` rebuilds the desktop's block engine with a 190 MB toolchain, so it runs only when the module or what it is
// built from changed (or when the changes are unknown), never for its own sake on a full run.
const all = { rust: true, release: true, gpuix: true, engine: true, connect: true, e2e: true, full: false }
const everything = { ...all, engine: false, full: true }
const self = /^(\.github\/(workflows\/ci\.yml|actions\/setup-pnpm-apps\/)|scripts\/ci-paths\.(mjs|test\.mjs)$)/
const paths = {
  rust: /^(crates\/|fixtures\/|Cargo\.(toml|lock)$|rust(-toolchain|fmt)\.toml$|\.cargo\/|\.config\/nextest\.toml$|scripts\/report-flaky-tests\.mjs$)/,
  release: /^(scripts\/|\.github\/|dist-workspace\.toml$|Cargo\.toml$|crates\/kybern\/dist\.toml$|crates\/kybern-drivers\/src\/cursor\/sdk\/)/,
  engine: /^(apps\/gpuix\/src\/ui\/engine\/wasm\/|apps\/mobile\/modules\/kybern-ui-sandbox\/(cpp|vendor)\/)/,
  // The desktop's block engine is built from the phone's sandbox core: its tests fail when the two drift apart.
  gpuix: /^(apps\/gpuix\/|apps\/mobile\/modules\/kybern-ui-sandbox\/|packages\/|scripts\/ui-redteam\/|assets\/release-background\.png$|fixtures\/|crates\/kybern-daemon\/src\/visuals\/)/,
  connect: /^services\/connect\//,
  // Kybern Connect from end to end: the service, the daemon and all it is built from, the shared client, and the phone's runtime.
  e2e: /^(services\/connect\/|crates\/|Cargo\.(toml|lock)$|rust-toolchain\.toml$|\.cargo\/|packages\/kybern-client\/|apps\/mobile\/(src\/(state|machines)\/|tests\/native-mocks\.mjs$))/,
}

export function affectedJobs(files) {
  if (files.some(file => self.test(file))) return { ...everything, engine: true }
  return { ...Object.fromEntries(Object.entries(paths).map(([job, pattern]) => [job, files.some(file => pattern.test(file))])), full: false }
}

// Root Cargo.toml with its `[workspace.package]` version blanked, and Cargo.lock without the
// versions of the workspace's own packages (the ones with no `source`). Equal results mean a
// change only bumped the workspace version, as scripts/release.sh does.
export function withoutWorkspaceVersion(file, text) {
  if (file === 'Cargo.toml') {
    workspaceVersion(text)
    return text.replace(/(^\[workspace\.package\][ \t]*\r?\n(?:(?!\[)[^\n]*\n)*?)version\s*=\s*"[^"]+"/m, '$1version = ""')
  }
  if (file === 'Cargo.lock') {
    return text.split(/(?=^\[\[package\]\]$)/m)
      .map(block => block.startsWith('[[package]]') && !/^source = /m.test(block) ? block.replace(/^version = "[^"]+"$/m, 'version = ""') : block)
      .join('')
  }
  throw new Error(`Not a workspace manifest: ${file}`)
}

export function workspaceVersion(manifest) {
  const section = manifest.split(/^\[workspace\.package\][ \t]*\r?$/m)[1]?.split(/^\[/m)[0]
  const version = section?.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
  if (!version) throw new Error('Cannot read the workspace version')
  return version
}

const command = (bin, args) => execFileSync(bin, args, {
  encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
})

// Whether a pull request changes `file` (root Cargo.toml or Cargo.lock) only in the workspace version,
// comparing the base branch's tip with the pull request's head. Anything unclear counts as a change.
function versionOnly(file, event, repository, run) {
  if (!['Cargo.toml', 'Cargo.lock'].includes(file)) return false
  const shas = [event.pull_request?.base?.sha, event.pull_request?.head?.sha]
  if (!shas.every(sha => /^[0-9a-f]{40}$/.test(sha ?? ''))) return false
  try {
    const [base, head] = shas.map(sha => run('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repository}/contents/${file}?ref=${sha}`]))
    return base !== head && withoutWorkspaceVersion(file, base) === withoutWorkspaceVersion(file, head)
  } catch {
    return false
  }
}

export function selectJobs(eventName, event, repository, run = command) {
  if (eventName === 'workflow_dispatch') return { ...everything }
  try {
    if (eventName === 'pull_request') {
      if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(event.number) || event.number < 1) {
        throw new Error('Invalid pull request')
      }
      const files = JSON.parse(run('gh', ['api', '--paginate', '--slurp',
        `repos/${repository}/pulls/${event.number}/files?per_page=100`])).flat()
      // GitHub caps this endpoint at 3,000 files. Never filter a truncated list.
      if (files.length >= 3000) return { ...all }
      const names = files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean))
      // A version bump needs no jobs of its own here: its push to main runs the full suite that the
      // release gate requires (below). Everything else in the pull request is filtered as usual.
      return affectedJobs(names.filter(name => !versionOnly(name, event, repository, run)))
    }
    if (eventName !== 'push' || event.ref !== 'refs/heads/main') throw new Error('Unexpected CI event')
    const { before, after } = event
    if (![before, after].every(sha => /^[0-9a-f]{40}$/.test(sha) && !/^0+$/.test(sha))) {
      throw new Error('No usable push comparison')
    }
    // Checkout is shallow. Fetch just the old endpoint; diff needs no ancestry.
    try { run('git', ['cat-file', '-e', `${before}^{commit}`]) } catch {
      run('git', ['fetch', '--no-tags', '--depth=1', 'origin', before])
    }
    const oldVersion = workspaceVersion(run('git', ['show', `${before}:Cargo.toml`]))
    const newVersion = workspaceVersion(run('git', ['show', `${after}:Cargo.toml`]))
    // A stable version needs the full suite on its commit (`scripts/check-release-ci.mjs`); a dev release
    // (`X.Y.Z-dev.N`) only needs main's CI on its commit to pass, so its bump runs the jobs its files affect.
    const stable = oldVersion !== newVersion && !/^\d+\.\d+\.\d+-dev\.\d+$/.test(newVersion)
    // Include both names of a rename as deletion + addition. NUL separators
    // preserve filenames with whitespace; compare the whole push, not HEAD^.
    const affected = affectedJobs(run('git', ['diff', '--name-only', '--no-renames', '-z', before, after, '--']).split('\0').filter(Boolean))
    return stable ? { ...everything, engine: affected.engine } : affected
  } catch {
    console.warn('Could not determine all changed inputs; running the full CI suite.')
    return { ...all }
  }
}

// A job that only runs when its group does, so its success says that the group passed.
const proof = {
  rust: 'test (ubuntu-24.04, daemon)', release: 'release checks', gpuix: 'gpuix (typecheck + test)',
  engine: 'ui engine (reproduce)', connect: 'connect (workerd)', e2e: 'connect (end to end)', full: 'test (macos-15, daemon)',
}

// The groups that already passed for exactly this code. A successful CI run leaves an artifact named after the git tree
// it tested (a pull request's run tests its merge with main, so the tree is main's own once it is merged unchanged).
// The name alone proves nothing: the run must be ci.yml's, of this repository and successful, and its jobs say the rest.
export function passedJobs(tree, repository, run = command) {
  const passed = Object.fromEntries(Object.keys(proof).map(group => [group, false]))
  try {
    if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error('No tree')
    const api = path => JSON.parse(run('gh', ['api', `repos/${repository}/actions/${path}`]))
    const { artifacts } = api(`artifacts?name=ci-passed-${tree}&per_page=10`)
    const runs = artifacts.map(({ workflow_run }) => workflow_run)
      .filter(from => from && from.head_repository_id === from.repository_id)
    for (const { id } of runs) {
      const { path, status, conclusion } = api(`runs/${id}`)
      if (path?.split('@')[0] !== '.github/workflows/ci.yml' || status !== 'completed' || conclusion !== 'success') continue
      const { jobs } = api(`runs/${id}/jobs?per_page=100`)
      for (const [group, name] of Object.entries(proof)) {
        passed[group] ||= jobs.some(job => job.name === name && job.conclusion === 'success')
      }
    }
    return passed
  } catch {
    console.warn('Could not tell what already passed for this code; skipping nothing.')
    return Object.fromEntries(Object.keys(proof).map(group => [group, false]))
  }
}

// What is left to run. A manual run always runs everything, and so does a push that needs the full suite: the release
// gate wants every job of a stable version in main's own run.
export function withoutPassed(eventName, jobs, passed) {
  if (eventName === 'workflow_dispatch' || (eventName === 'push' && jobs.full)) return jobs
  const left = Object.fromEntries(Object.entries(jobs).map(([group, needed]) => [group, needed && !passed[group]]))
  // The macOS tests are legs of the Rust jobs.
  if (left.full) left.rust = true
  return left.rust ? { ...left, full: jobs.full } : left
}

// A draft runs no Rust jobs, nor the one that builds the daemon for Connect: marking it ready does.
export function planJobs(eventName, event, repository, tree, run = command) {
  const jobs = selectJobs(eventName, event, repository, run)
  if (eventName === 'pull_request' && event.pull_request?.draft === true) Object.assign(jobs, { rust: false, e2e: false, full: false })
  return withoutPassed(eventName, jobs, passedJobs(tree, repository, run))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const tree = command('git', ['rev-parse', 'HEAD^{tree}']).trim()
  const jobs = planJobs(process.env.GITHUB_EVENT_NAME, event, process.env.GITHUB_REPOSITORY, tree)
  const output = Object.entries({ ...jobs, tree }).map(([name, value]) => `${name}=${value}`).join('\n') + '\n'
  console.log(output.trimEnd())
  appendFileSync(process.env.GITHUB_OUTPUT, output)
}
