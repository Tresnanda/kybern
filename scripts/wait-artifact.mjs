#!/usr/bin/env node
// Wait until this workflow run holds an artifact another of its jobs builds, so
// a job can set itself up in parallel and continue the moment its input exists
// instead of `needs:`-waiting for the whole producing job set:
//
//   --target <dist target>   dist's archive for that target, from
//                            dist-archives.yml (desktop-beta.yml's bundles)
//   --artifact <name> --job <job name>
//                            any artifact and the job that uploads it
//                            (gpuix-platforms.yml's check shards wait for the
//                            scratch daemon)
//   --job <job name>         that job's success (the Linux check shards wait
//                            for the WPE WebKit build, whose output is a cache)
//
//   --run <run id>           look in that run (its latest attempt) instead of
//                            this one: the tag's Release run, for the betas
//
// Needs GH_TOKEN with `actions: read`, GITHUB_REPOSITORY, GITHUB_RUN_ID and
// GITHUB_RUN_ATTEMPT. Fails at once when the producing job failed or was
// cancelled, and after 60 minutes without the artifact.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

/** The artifact dist-archives.yml uploads for `target` in a release or a desktop.yml dry run. */
export const distArchive = target => `artifacts-build-local-${target}`

/** dist-archives.yml's `archive (<targets>)`, called as `custom-dist-archives / …` (release.yml) or `binaries / …` (desktop.yml). */
export const distBuildJob = target => job => {
  const match = job.name.match(/(?:^|\/ )(?:build-local-artifacts|binaries|archive) \((.*)\)$/)
  return Boolean(match && match[1].split(', ').includes(target))
}

/** A job of this run by its name, also when it runs inside a called workflow (`caller / name`). */
export const namedJob = name => job => job.name === name || job.name.endsWith(` / ${name}`)

export function assess(artifacts, jobs, artifact, producer) {
  if (artifact && artifacts.some(found => found.name === artifact && !found.expired)) return { state: 'ready' }
  const job = jobs.find(producer)
  if (!artifact && job?.status === 'completed' && job.conclusion === 'success') return { state: 'ready' }
  if (job?.status === 'completed') {
    // A successful job uploads before it completes; give the listing a moment to catch up.
    if (job.conclusion === 'success') return { state: 'waiting', reason: `${job.name} finished; waiting for ${artifact} to be listed.` }
    return { state: 'failed', reason: `${job.name} ended ${job.conclusion}${artifact ? `, so ${artifact} will not come` : ''}.` }
  }
  return { state: 'waiting', reason: job ? `${job.name} is ${job.status}.` : `${artifact ? `The job that uploads ${artifact}` : 'The job'} has not started yet.` }
}

const api = endpoint => JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }))

async function main() {
  const option = name => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined }
  const target = option('target')
  const artifact = target ? distArchive(target) : option('artifact')
  const producer = target ? distBuildJob(target) : namedJob(option('job') ?? '')
  const { GITHUB_REPOSITORY: repo } = process.env
  const other = option('run')
  const run = other ?? process.env.GITHUB_RUN_ID
  const attempt = other ? undefined : (process.env.GITHUB_RUN_ATTEMPT ?? '1')
  if ((artifact !== undefined && !/^[\w.-]+$/.test(artifact)) || (!target && !option('job')) || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^\d+$/.test(run ?? '') || !/^\d*$/.test(attempt ?? '')) {
    throw new Error('Usage: wait-artifact.mjs --target <dist target> | [--artifact <name>] --job <job name> [--run <run id>], with GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT set.')
  }
  const awaited = artifact ?? option('job')
  const started = Date.now()
  const deadline = started + 60 * 60_000
  let last = ''
  for (;;) {
    let result
    try {
      const artifacts = artifact ? api(`repos/${repo}/actions/runs/${run}/artifacts?name=${artifact}&per_page=100`).artifacts : []
      // Another run may be re-run while this waits: follow its latest attempt.
      const current = other ? api(`repos/${repo}/actions/runs/${run}`).run_attempt : attempt
      const jobs = api(`repos/${repo}/actions/runs/${run}/attempts/${current}/jobs?per_page=100`).jobs
      result = assess(artifacts, jobs, artifact, producer)
    } catch (error) {
      result = { state: 'waiting', reason: `GitHub did not answer (${String(error.message).split('\n')[0]}); trying again.` }
    }
    if (result.state === 'ready') {
      console.log(`${awaited} is ready after ${Math.round((Date.now() - started) / 1000)} s.`)
      return
    }
    if (result.state === 'failed') throw new Error(result.reason)
    if (result.reason !== last) console.log(result.reason)
    last = result.reason
    if (Date.now() >= deadline) throw new Error(`No ${awaited} after 60 minutes.`)
    await new Promise(done => setTimeout(done, 10_000))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
