import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assessCI, isDevTag, qualifies, requiredJobs, verifyJobs } from './check-release-ci.mjs'
const sha = 'a'.repeat(40)
const run = { id: 1, head_sha: sha, head_branch: 'main', event: 'push', run_number: 1, run_attempt: 1, status: 'completed', conclusion: 'success' }
test('only an exact main push, manual or nightly run qualifies', () => {
  for (const change of [{ head_sha: 'b'.repeat(40) }, { event: 'pull_request' }, { head_branch: 'feature' }, { event: 'workflow_dispatch', head_branch: 'feature' }]) assert.equal(assessCI([{ ...run, ...change }], sha).state, 'waiting')
  assert.equal(assessCI([run], sha).state, 'success')
  assert.equal(assessCI([{ ...run, event: 'workflow_dispatch' }], sha).state, 'success')
  assert.equal(assessCI([{ ...run, event: 'schedule' }], sha).state, 'success')
})
test('pending or unsuccessful CI cannot publish', () => {
  assert.equal(assessCI([{ ...run, status: 'in_progress' }], sha).state, 'waiting')
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', null]) assert.equal(assessCI([{ ...run, conclusion }], sha).state, 'failed')
})
test('latest run and attempt take precedence over prior success', () => {
  assert.equal(assessCI([run, { ...run, run_attempt: 2, conclusion: 'failure' }], sha).state, 'failed')
  assert.equal(assessCI([run, { ...run, run_number: 2, status: 'queued' }], sha).state, 'waiting')
  assert.equal(assessCI([run, { ...run, event: 'workflow_dispatch', run_number: 2, status: 'queued' }], sha).state, 'waiting')
})
test('every required job must complete successfully', () => {
  const jobs = requiredJobs.map(name => ({ name, status: 'completed', conclusion: 'success' }))
  assert.equal(verifyJobs(jobs), true)
  for (const name of requiredJobs) {
    assert.equal(verifyJobs(jobs.filter(job => job.name !== name)), false, `missing ${name}`)
    for (const conclusion of ['skipped', 'failure', 'cancelled']) {
      assert.equal(verifyJobs(jobs.map(job => job.name === name ? { ...job, conclusion } : job)), false, `${name}: ${conclusion}`)
    }
  }
})

test('a dev tag needs main CI on its commit to have passed, not the full suite', () => {
  for (const tag of ['v0.21.0-dev.1', 'v1.2.3-dev.10']) assert.equal(isDevTag(tag), true, tag)
  for (const tag of ['v0.21.0', 'v0.21.0-rc.1', 'v0.21.0-dev', 'v0.21.0-dev.x', '0.21.0-dev.1', undefined]) assert.equal(isDevTag(tag), false, String(tag))
  // A filtered main run skips jobs: enough for a dev release, never for a stable one.
  const filtered = requiredJobs.map(name => ({ name, status: 'completed', conclusion: name === 'gpuix (typecheck + test)' ? 'skipped' : 'success' }))
  assert.equal(qualifies('v0.21.0-dev.1', filtered), true)
  assert.equal(qualifies('v0.21.0', filtered), false)
  assert.equal(qualifies('v0.21.0-rc.1', filtered), false)
  // The run itself still has to succeed, and still has to be main's run for that exact commit.
  assert.equal(assessCI([{ ...run, conclusion: 'failure' }], sha).state, 'failed')
  assert.equal(assessCI([{ ...run, head_branch: 'feature' }], sha).state, 'waiting')
})

async function releaseJobs() {
  const { readFileSync } = await import('node:fs')
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  const host = workflow.split('\n  host:\n')[1].split('\n  announce:')[0]
  const expression = host.match(/if: \$\{\{ (.*) \}\}/)[1]
  // Whether host runs when `job` ends with `result` and every other job succeeds.
  const allowed = (job, result) => {
    const js = expression.replaceAll('always()', 'true')
      .replaceAll("needs.plan.outputs.publishing", "'true'")
      .replace(/needs\.([\w-]+)\.result/g, (_, name) => JSON.stringify(name === job ? result : 'success'))
    return Function(`return (${js})`)()
  }
  return { workflow, host, allowed }
}

test('generated release host blocks a failed or cancelled gate', async () => {
  const { host, allowed } = await releaseJobs()
  assert.match(host, /needs:[\s\S]*- custom-release-ci/)
  assert.equal(allowed('custom-release-ci', 'success'), true)
  for (const result of ['failure', 'cancelled']) assert.equal(allowed('custom-release-ci', result), false)
})

test('desktop bundles start with the plan and wait for their own archive, and host waits for every build, them and the gate', async () => {
  const { workflow, host, allowed } = await releaseJobs()
  const desktop = workflow.split('\n  custom-desktop:\n')[1].split('\n  # Determines if we should publish')[0]
  const needs = desktop.match(/    needs:\n((?:      - [\w-]+\n)+)/)[1].split('\n').map(line => line.replace('      - ', '')).filter(Boolean)
  // Each bundle sets up during the builds and waits for its own archive; the gate waits for CI.
  assert.deepEqual(needs, ['plan'])
  // …and runs exactly when the archives are built, so a pull request's plan-only run starts no bundle.
  const buildIf = workflow.split('\n  build-local-artifacts:\n')[1].match(/^    if: (.*)$/m)[1]
  assert.equal(desktop.match(/^    if: (.*)$/m)?.[1], buildIf)
  assert.match(desktop, /uses: \.\/\.github\/workflows\/desktop\.yml/)
  assert.match(desktop, /"actions": "read"/)
  assert.match(host, /needs:[\s\S]*- build-local-artifacts[\s\S]*- custom-release-ci[\s\S]*- custom-desktop/)
  for (const result of ['failure', 'cancelled']) assert.equal(allowed('build-local-artifacts', result), false)
  const bundles = (await import('node:fs')).readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8')
  assert.equal(bundles.match(/run: node scripts\/wait-artifact\.mjs --target /g).length, 3)
  for (const result of ['failure', 'cancelled']) assert.equal(allowed('custom-desktop', result), false)
})

test('every required job is a job of ci.yml, with manual full runs and tested path selection', async () => {
  const { readFileSync } = await import('node:fs')
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const fullTestOs = JSON.parse(workflow.match(/test-os: \$\{\{ steps\.paths\.outputs\.full == 'true' && '(\[.*?\])'/)[1])
  const jobs = workflow.split('\njobs:\n')[1].split(/\n  (?=[\w-]+:\n)/)
  const names = jobs.flatMap(job => {
    const template = job.match(/^    name: (.*)$/m)?.[1]
    if (!template) return []
    // Expand `${{ matrix.key }}` over the `key: [a, b]` lists of the job's matrix, and the test
    // runners over the most `changes` can list (a full run's).
    const lists = Object.fromEntries([...job.matchAll(/^        (\w+): \[(.*)\]$/gm)].map(([, key, values]) => [key, values.split(',').map(value => value.trim())]))
    if (/^        os: \$\{\{ fromJSON\(needs\.changes\.outputs\.test-os\) \}\}$/m.test(job)) lists.os = fullTestOs
    return Object.entries(lists).reduce((names, [key, values]) =>
      names.flatMap(name => values.map(value => name.replace(`\${{ matrix.${key} }}`, value))), [template])
  })
  for (const name of requiredJobs) assert.ok(names.includes(name), `ci.yml has no job named "${name}"`)
  assert.match(workflow, /\n  workflow_dispatch:/)
  const changes = jobs.find(job => job.trimStart().startsWith('changes:'))
  assert.match(changes, /run: node scripts\/ci-paths\.mjs/)
  assert.match(workflow, /node --test scripts\/ci-paths\.test\.mjs/)
  // Affected main checks still populate caches PRs and releases can restore.
  assert.match(workflow, /shared-key: check\n\s+save-if: \$\{\{ github.ref == 'refs\/heads\/main' \}\}/)
  // The test jobs quarantine flaky tests: nextest's ci profile retries once and the reporter
  // lists them in the job summary (no issues), while a test that fails both attempts still fails the job.
  const testJob = jobs.find(job => job.trimStart().startsWith('test:'))
  assert.match(testJob, /run: set -f && cargo nextest run \$PACKAGES --profile ci\n/)
  // The legs together cover the whole workspace: the daemon's unit tests, every integration test and binary of the
  // daemon and the shipped package, and every other crate.
  assert.match(testJob, /'--package kybern-daemon --lib'/)
  assert.match(testJob, /'--package kybern --package kybern-daemon --test \* --bins'/)
  assert.match(testJob, /'--workspace --exclude kybern-daemon --exclude kybern'/)
  assert.match(workflow, /\n  schedule:\n/)
  assert.match(testJob, /tool: cargo-nextest@\d+\.\d+\.\d+\n/)
  assert.match(testJob, /uses: taiki-e\/install-action@[0-9a-f]{40} /)
  assert.match(testJob, /if: \$\{\{ !cancelled\(\) \}\}[\s\S]*run: node scripts\/report-flaky-tests\.mjs target\/nextest\/ci\/junit\.xml/)
  assert.doesNotMatch(testJob, /issues: write/)
  assert.doesNotMatch(testJob, /continue-on-error/)
  const nextest = readFileSync(new URL('../.config/nextest.toml', import.meta.url), 'utf8')
  const profile = name => nextest.split(`\n[profile.${name}]\n`)[1].split('\n[')[0]
  assert.match(profile('ci'), /^retries = 1$/m)
  assert.match(profile('default'), /^retries = 0$/m)
  assert.match(profile('ci.junit'), /^path = "junit\.xml"$/m)
})

test('GPUIX bundles both macOS targets from dist binaries without compiling the daemon', async () => {
  const { readFileSync } = await import('node:fs')
  const workflow = readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8')
  const gpuix = workflow.split('\n  gpuix:\n')[1].split('\n  gpuix-wpe:')[0]
  assert.match(gpuix, /- target: aarch64-apple-darwin\n\s+os: macos-15/)
  assert.match(gpuix, /- target: x86_64-apple-darwin\n\s+os: macos-15/)
  // Linux and Windows are jobs of their own; nothing about them lives in the macOS matrix.
  assert.doesNotMatch(gpuix, /windows-2022|msvc|ubuntu|unknown-linux|bundle-gpuix-linux|continue-on-error|matrix\.beta/)
  assert.match(gpuix, /dist-binaries\.mjs --target "\$KYBERN_GPUIX_TARGET"/)
  assert.match(gpuix, /--pattern "kybern-\$KYBERN_GPUIX_TARGET\.\*"/)
  assert.doesNotMatch(gpuix, /cargo build/)
  assert.match(gpuix, /name: desktop-gpuix-\$\{\{ matrix\.target \}\}/)
})

test('the release Mac builds and the desktop dry run use the same supported macOS runners', async () => {
  const { readFileSync, readdirSync } = await import('node:fs')
  const config = readFileSync(new URL('../dist-workspace.toml', import.meta.url), 'utf8')
  const runners = config.split('\n[dist.github-custom-runners]\n')[1].split('\n[')[0]
  const binaries = readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8')
    .split('\n  binaries:\n')[1].split('\n  gpuix:\n')[0]
  // Without an entry dist falls back to its own default runner, macos-14 in dist 0.32.
  for (const target of ['aarch64-apple-darwin', 'x86_64-apple-darwin']) {
    const runner = runners.match(new RegExp(`^${target} = (?:"([\\w.-]+)"|\\{ runner = "([\\w.-]+)")`, 'm'))
    assert.ok(runner, `dist-workspace.toml has no custom runner for ${target}`)
    assert.match(binaries, new RegExp(`- target: ${target}\\n\\s+os: ${runner[1] ?? runner[2]}\\n`))
  }
  // GitHub retired macos-13 and macos-14 (actions/runner-images#13518).
  const workflows = new URL('../.github/workflows/', import.meta.url)
  for (const [name, text] of [['dist-workspace.toml', config], ...readdirSync(workflows).map(file => [file, readFileSync(new URL(file, workflows), 'utf8')])]) {
    assert.doesNotMatch(text.replace(/#.*$/gm, ''), /macos-1[34]\b/, `${name} uses a retired macOS runner`)
  }
})

test('the Linux GPUIX beta is its own job: dist\'s musl binaries on the ubuntu-22.04 glibc floor', async () => {
  const { readFileSync } = await import('node:fs')
  const workflow = readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8')
  const linux = workflow.split('\n  gpuix-linux:\n')[1].split('\n  gpuix-windows:')[0]
  assert.match(linux, /runs-on: ubuntu-22\.04/)
  assert.doesNotMatch(linux, /matrix\./)
  assert.match(linux, /KYBERN_DIST_TARGET: x86_64-unknown-linux-musl/)
  assert.match(linux, /dist-binaries\.mjs --target "\$KYBERN_DIST_TARGET"/)
  assert.match(linux, /--pattern "kybern-\$KYBERN_DIST_TARGET\.\*"/)
  assert.match(linux, /scripts\/bundle-gpuix-linux\.sh/)
  assert.doesNotMatch(linux, /cargo build/)
  // No step is let off: a broken package fails the job before its upload.
  assert.doesNotMatch(linux, /^ {8}continue-on-error/m)
  assert.match(linux, /name: desktop-gpuix-x86_64-unknown-linux-gnu/)
})

test('the Windows GPUIX beta is its own job, and its installer is checked before upload', async () => {
  const { readFileSync } = await import('node:fs')
  const workflow = readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8')
  const windows = workflow.split('\n  gpuix-windows:\n')[1].split('\n  manifest:')[0]
  assert.match(windows, /runs-on: windows-2022/)
  assert.doesNotMatch(windows, /matrix\./)
  assert.match(windows, /scripts\/bundle-gpuix-windows\.sh/)
  assert.match(windows, /dist-binaries\.mjs --target "\$KYBERN_GPUIX_TARGET"/)
  assert.doesNotMatch(windows, /cargo build/)
  assert.match(windows, /name: desktop-gpuix-x86_64-pc-windows-msvc/)
  // The blocking installer check (smoke run included) precedes the upload; only the real-launch step is informational.
  const check = windows.indexOf('verify-install.ps1 \\\n'), upload = windows.indexOf('actions/upload-artifact')
  assert.ok(check > 0 && check < upload, 'verify-install.ps1 must run before the upload')
  const checkStep = windows.slice(windows.lastIndexOf('      - name:', check), upload)
  assert.doesNotMatch(checkStep, /continue-on-error/)
  assert.match(windows.slice(upload), /name: Launch the installed app\n\s+continue-on-error: true/)
  assert.doesNotMatch(windows.slice(0, upload), /^ {8}continue-on-error/m)
})

test('a Linux or Windows bundle failure only drops its latest.json entry: it cannot fail the desktop workflow that host waits for', async () => {
  const { readFileSync } = await import('node:fs')
  const read = file => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8')
  const workflow = read('desktop.yml')
  const jobs = Object.fromEntries(workflow.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/).map(job => [job.match(/^  ([\w-]+):/)[1], job]))
  assert.deepEqual(Object.keys(jobs), ['binaries', 'keychain-helper', 'gpuix', 'gpuix-wpe', 'gpuix-linux', 'gpuix-windows', 'manifest'])
  const jobLevel = job => jobs[job].match(/^ {4}continue-on-error: (.*)$/m)?.[1]
  // dist's generated host publishes only when custom-desktop (this whole workflow) succeeded.
  const { allowed } = await releaseJobs()
  assert.equal(allowed('custom-desktop', 'success'), true)
  assert.equal(allowed('custom-desktop', 'failure'), false)
  // So the betas must not fail it: job-level continue-on-error, and WPE through its `optional` input.
  for (const job of ['gpuix-linux', 'gpuix-windows']) assert.equal(jobLevel(job), 'true', job)
  assert.match(jobs['gpuix-wpe'], /uses: \.\/\.github\/workflows\/gpuix-wpe\.yml\n\s+with:\n\s+optional: true\n/)
  const wpe = read('gpuix-wpe.yml')
  assert.match(wpe, /\n {6}optional:\n(?: {8}.*\n)*? {8}default: false\n/)
  assert.match(wpe, /\n {4}continue-on-error: \$\{\{ inputs\.optional == true \}\}\n/)
  // The on-screen checks keep a failed WPE build fatal.
  assert.doesNotMatch(read('gpuix-platforms.yml'), /optional:/)
  // Everything publication needs still fails it, and the manifest needs the Macs, whatever the betas did.
  for (const job of ['binaries', 'keychain-helper', 'gpuix', 'manifest']) assert.equal(jobLevel(job), undefined, job)
  assert.match(jobs.manifest, /needs: \[gpuix, gpuix-linux, gpuix-windows\]\n/)
  assert.match(jobs.manifest, /\n {4}if: \$\{\{ !cancelled\(\) && needs\.gpuix\.result == 'success' \}\}\n/)
  assert.match(jobs.manifest, /name: artifacts-desktop[\s\S]*if-no-files-found: error/)
})

test('every apt-get in CI and the release goes through the retrying helper', async () => {
  const { readFileSync, readdirSync } = await import('node:fs')
  const root = new URL('../.github/', import.meta.url)
  const files = [
    ...readdirSync(new URL('workflows/', root)).map(file => new URL(`workflows/${file}`, root)),
    ...readdirSync(new URL('actions/', root)).map(dir => new URL(`actions/${dir}/action.yml`, root)),
  ]
  let calls = 0
  for (const file of files) {
    const text = readFileSync(file, 'utf8').replace(/#.*$/gm, '')
    assert.doesNotMatch(text, /apt-get|\bapt install/, file.pathname)
    calls += text.match(/scripts\/ci-apt-install\.sh /g)?.length ?? 0
  }
  assert.ok(calls >= 10, `only ${calls} calls to scripts/ci-apt-install.sh`)
  const helper = readFileSync(new URL('./ci-apt-install.sh', import.meta.url), 'utf8')
  assert.match(helper, /Acquire::Retries=5/)
  assert.match(helper, /Acquire::https?::Timeout=/)
  // The fallback leaves the runner's mirror list for the Ubuntu archive and security hosts.
  assert.match(helper, /mirror\\\+file:\/etc\/apt\/apt-mirrors\\\.txt/)
  assert.match(helper, /http:\/\/archive\.ubuntu\.com\/ubuntu\//)
  assert.match(helper, /http:\/\/security\.ubuntu\.com\/ubuntu\//)
})

test('actions in the GPUIX workflows are pinned to a commit, setup-python included', async () => {
  const { readFileSync } = await import('node:fs')
  for (const file of ['desktop.yml', 'gpuix-addon.yml', 'gpuix-platforms.yml']) {
    const workflow = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8')
    for (const [, action] of workflow.matchAll(/uses: (actions\/setup-python@\S+)/g)) assert.match(action, /@[0-9a-f]{40}$/, `${file}: ${action}`)
  }
})

test('a dev release publishes its feed to the rolling dev-feed release after the release exists', async () => {
  const { readFileSync } = await import('node:fs')
  const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  const job = release.split('\n  custom-dev-feed:\n')[1]
  assert.ok(job, 'release.yml has no custom-dev-feed job')
  assert.match(job, /needs:\n\s+- plan\n\s+- announce\n/)
  assert.match(job, /uses: \.\/\.github\/workflows\/dev-feed\.yml/)
  const feed = readFileSync(new URL('../.github/workflows/dev-feed.yml', import.meta.url), 'utf8')
  // Only a dev tag touches the feed, and the feed is the URL the desktop and daemon read.
  assert.match(feed, /if: github\.event_name == 'push' && github\.ref_type == 'tag' && contains\(github\.ref_name, '-dev\.'\)/)
  assert.match(feed, /gh release upload dev-feed feed\/latest-dev\.json --clobber/)
  const updater = JSON.parse(readFileSync(new URL('../apps/gpuix/src/platform/updater.json', import.meta.url), 'utf8'))
  assert.deepEqual(updater.devEndpoints, ['https://github.com/Tresnanda/kybern/releases/download/dev-feed/latest-dev.json'])
  const daemon = readFileSync(new URL('../crates/kybern-daemon/src/self_update.rs', import.meta.url), 'utf8')
  assert.match(daemon, /releases\/download\/dev-feed\/latest-dev\.json/)
  // desktop.yml hands either feed file to the release.
  assert.match(readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8'), /cp dist\/kybern-\* dist\/latest\*\.json release\//)
})
