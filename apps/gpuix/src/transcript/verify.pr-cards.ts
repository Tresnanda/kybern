/**
 * Pull request cards under turns (#297 §6), mock RPC only: an open pull request that is ready to merge, a merged one, one with
 * failing checks, and one whose detail fails because gh is missing (the Problem row with its install fix, never the raw text).
 * Merge asks first and sends `github.pr.action` with the head it showed. `bun src/transcript/verify.pr-cards.ts [--light]`
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'
import { captureWindow } from './live.ts'
import { actionFixture } from '../pulls/verify.fixture.ts'

const mode = process.argv.includes('--light') ? 'light' : 'dark'
const out = process.env.KYBERN_VERIFY_OUTPUT ?? path.join(import.meta.dir, '../../../../.kybern-artifacts/pr-cards')
mkdirSync(out, { recursive: true })
const fixture = actionFixture({ prCards: true })
const f = await launchFixture(path.join(import.meta.dir, '../main.tsx'), { ...fixture.env, KYBERN_APPEARANCE: mode })
const a = f.app
const shot = async (name: string) => { const file = path.join(out, `${name}-${mode}.png`); try { captureWindow(f.pid, file) } catch { await a.screenshot({ path: file }) }; console.log(`[pr-cards] ${file}`) }
const painted = async () => (await a.call('getPaintedText', {})).text.join('\n')
try {
  await a.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
  await a.getByTestId('pr-card-problem').waitFor({ timeoutMs: 15000 })
  await Bun.sleep(800)
  await shot('pr-cards')
  const text = await painted()
  assert.match(text, /Preserve reading position while streaming/)
  assert.match(text, /All 6 passed/)
  assert.match(text, /Address review on the reading-position fix/)
  assert.match(text, /Merged/)
  assert.match(text, /2 failing · 7 passed/)
  assert.match(text, /Review required/)
  assert.match(text, /Install GitHub CLI/)
  assert.doesNotMatch(text, /program not found|RpcCallError/, 'the raw error stays behind Show details')
  assert.equal(await a.getByTestId('pr-card').count(), 4, 'one card per linked pull request')
  assert.equal(await a.getByTestId('pr-card-merge').count(), 1, 'only the ready pull request offers Merge')

  const details = fixture.calls.filter(m => m === 'github.pr.detail').length
  await a.getByTestId('pr-card-merge').click()
  await a.getByTestId('pr-card-confirm').waitFor({ timeoutMs: 5000 })
  await Bun.sleep(300)
  await shot('pr-card-merge-confirm')
  await a.getByTestId('pr-card-confirm-submit').click()
  await Bun.sleep(800)
  const merge = fixture.actions.find(x => x.action === 'merge')
  assert.ok(merge, 'Merge sends github.pr.action')
  assert.equal(merge.number, 108)
  assert.equal(merge.head_sha, '1234567890abcdef')
  assert.ok(fixture.calls.filter(m => m === 'github.pr.detail').length > details, 'the card reads the pull request again after merging')
  console.log(`[pr-cards] ok (${mode})`)
} finally {
  await a.close().catch(() => {})
  fixture.close()
}
