import { describe, expect, test } from 'bun:test'
import { RpcCallError } from '../../../../packages/kybern-client/src/client.ts'
import { ghProblem } from '../../../../packages/kybern-client/src/prReview.ts'
import { problemCopy } from './problemCopy.ts'

const daemonError = (message: string, problem: object) => new RpcCallError({ code: -32003, message, data: { problem } })

describe('problem copy', () => {
  test('a missing gh says why, offers the install and never shows the raw error', () => {
    const copy = problemCopy(ghProblem(daemonError('The GitHub CLI (gh) isn’t installed.', { kind: 'tool_missing', subject: 'gh', detail: 'run gh: program not found' })), 'pull requests')
    expect(copy.title).toBe('Install GitHub CLI to see pull requests')
    expect(copy.body).toContain('your own GitHub sign-in')
    expect([copy.action, copy.primaryLabel, copy.retryLabel]).toEqual(['install-gh', 'Install GitHub CLI', 'Check again'])
    expect(`${copy.title} ${copy.body}`).not.toContain('RpcCallError')
  })

  test('the old daemon’s bare "run gh" reads the same way', () => {
    expect(problemCopy(ghProblem(new RpcCallError({ code: -32602, message: 'run gh' })), 'pull requests').action).toBe('install-gh')
  })

  test('other cases say what to do next and keep the detail for the disclosure', () => {
    const forbidden = ghProblem(daemonError('GitHub refused this', { kind: 'permission', subject: 'gh', detail: 'HTTP 403: Resource not accessible' }))
    expect(problemCopy(forbidden, 'this pull request')).toMatchObject({ title: 'GitHub refused access', action: null, retryLabel: 'Try again' })
    expect(forbidden.detail).toBe('HTTP 403: Resource not accessible')
    expect(problemCopy({ kind: 'not_found', subject: 'github_remote' }, 'pull requests').title).toBe('This project isn’t on GitHub')
    const other = ghProblem(new Error('gh pr list: boom'))
    expect(problemCopy(other, 'pull requests')).toMatchObject({ title: "Couldn't load pull requests", action: null })
    expect(other.detail).toBe('gh pr list: boom')
    // A case this client has no words for (a tool it doesn't know) uses the daemon's fallback words.
    expect(problemCopy({ kind: 'tool_missing', title: 'Install the helper', hint: 'Kybern needs a helper. Install it, then try again.' }, 'pull requests')).toMatchObject({ title: 'Install the helper', body: 'Kybern needs a helper. Install it, then try again.' })
  })
})

