// A pull request the turn created or pushed to (`pull_request_linked`, #297 §6), drawn under the turn like the edited-files card:
// its title and number, state, checks and review, and the pull request page's main actions in place. The pull request is read
// with `github.pr.detail` from the project that owns its repository, once per card mount, and kept per pull request so a
// remounted row (virtual list, reload) draws at once. It reads again when a row mounts or the window shows after a minute,
// on Try again, and after a merge.
import { LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { memo, useEffect, useMemo, useState } from 'react'
import { assessPullRequest, checksOutcome, checksPhrase, reviewDecisionWord } from '../../../../packages/kybern-client/src/pullRequests.ts'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { PrDetailResult, PullRequestLink } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { glyph } from '../icons.tsx'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { getNav } from '../nav/store.ts'
import { raisedRim, useGlass } from '../platform/glass.ts'
import { onWindowVisibility } from '../native/visibility.ts'
import { problemLine } from '../problems/describe.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { prCall } from '../pulls/client.ts'
import { StatePill } from '../pulls/detail/Heading.tsx'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { openPullTab } from '../pulls/openTab.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import type { PrTarget } from '../pulls/tabTargets.ts'
import { useApp } from '../state.ts'
import { over } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { alpha, fg, muted, TEXT } from './kit.tsx'

const EXTERNAL = glyph(LinkSquare02Icon)
/** A card shows what it read up to this long ago before it reads again. */
const FRESH_MS = 60_000
const KEPT = 32

type Entry = { target: PrTarget | null; detail?: PrDetailResult; error?: Error; at: number }
const cache = new Map<string, Entry>()
const keyOf = (link: PullRequestLink) => `${link.owner.toLowerCase()}/${link.repo.toLowerCase()}#${link.number}`
function remember(key: string, entry: Entry) {
  cache.delete(key); cache.set(key, entry)
  while (cache.size > KEPT) cache.delete(cache.keys().next().value!)
}

/** The pull request behind `link`: its owning project (null when no known project has the repository) and its detail. */
function usePull(link: PullRequestLink) {
  const key = keyOf(link)
  const connection = useApp(s => s.status)
  const [entry, setEntry] = useState<Entry | undefined>(() => cache.get(key))
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (connection !== 'open') return
    const known = cache.get(key)
    if (known && revision === 0 && Date.now() - known.at < FRESH_MS) { setEntry(known); return }
    let live = true
    void (async () => {
      const target = known?.target ?? await knownPullTarget(link.url).catch(() => null)
      let next: Entry = { target, at: Date.now() }
      if (target) {
        try {
          const detail = await prCall(target.projectId, 'github.pr.detail', { project_id: target.projectId, number: target.number, ...(target.repo ? { repo: target.repo } : {}) })
          // An unchanged answer keeps the old object, so the row does not redraw.
          next = { ...next, detail: known?.detail && JSON.stringify(known.detail) === JSON.stringify(detail) ? known.detail : detail }
        } catch (e) { next = { ...next, detail: known?.detail, error: asError(e) } }
      }
      remember(key, next)
      if (live) setEntry(next)
    })()
    return () => { live = false }
  }, [key, revision, connection])
  // Back in the window after a while: read again (GitHub sends Kybern no change events).
  useEffect(() => onWindowVisibility(visible => {
    const known = cache.get(key)
    if (visible && known && Date.now() - known.at >= FRESH_MS) setRevision(n => n + 1)
  }), [key])
  return { entry, refresh: () => setRevision(n => n + 1) }
}

export const PrCard = memo(function PrCard({ link }: { link: PullRequestLink }) {
  const t = useTheme()
  const g = useGlass()
  const { entry, refresh } = usePull(link)
  const [confirming, setConfirming] = useState(false)
  const detail = entry?.detail
  const pr = detail?.pull_request
  const target = entry?.target ?? null
  const assessment = useMemo(() => detail ? assessPullRequest(detail) : null, [detail])
  const canMerge = !!detail && pr?.state === 'OPEN' && assessment?.primary.kind === 'merge' && detail.viewer?.can_merge !== false
  const summary = pr?.checks_summary
  const outcome = checksOutcome(summary)
  const checksColor = outcome === 'failed' ? t.red : outcome === 'pending' ? t.warning : outcome === 'passed' ? t.green : t.textSecondary
  const review = pr?.state === 'OPEN' ? reviewDecisionWord(pr.review_decision) : ''
  const border = t.variant === 'dark' ? alpha(t.borderLight, 0.55) : t.borderLight
  const radius = 10.4
  const title = pr?.title ?? `${link.owner}/${link.repo}`
  return (
    <div testId="pr-card" style={{ position: 'relative', display: 'flex', flexDirection: 'column', marginTop: 8, marginBottom: 4, borderRadius: radius, overflow: 'hidden', borderWidth: 1, borderColor: raisedRim(g, border), backgroundColor: g.on ? g.raised : undefined }}>
      <GlassEdge radius={radius} color={g.highlight} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 12, paddingRight: 8, paddingTop: 8, paddingBottom: 8, backgroundColor: g.on ? g.band : over(alpha(t.codeSurface, 0.4), t.surface) }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Label color={fg(t, 0.92)} lineHeight={TEXT.lineHeight} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{title}</Label>
            <Label color={muted(t)} lineHeight={TEXT.lineHeight} style={{ flexShrink: 0 }}>{`#${link.number}`}</Label>
          </div>
          {pr && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <StatePill pr={pr} />
              {pr.state === 'OPEN' && <Label color={checksColor} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{checksPhrase(summary)}</Label>}
              {review && <Label color={t.textSecondary} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{review}</Label>}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {canMerge && <Button testId="pr-card-merge" size="sm" variant="primary" onClick={() => setConfirming(true)}>{assessment!.primary.label}</Button>}
          {target && <Button testId="pr-card-open" size="sm" onClick={() => openPullTab(target)}>Open</Button>}
          <IconButton testId="pr-card-github" label="Open on GitHub" icon={EXTERNAL} size="sm" onClick={() => openUrl(link.url)} />
        </div>
      </div>
      {entry?.error && !detail && <div style={{ padding: 8, borderTopWidth: 1, borderColor: raisedRim(g, border) }}><ProblemLine testId="pr-card-problem" error={entry.error} action="load this pull request" retry={refresh} projectId={target?.projectId} /></div>}
      {confirming && detail && target && <MergeDialog detail={detail} target={target} method={assessment?.primary.method} close={() => setConfirming(false)} onMerged={() => { setConfirming(false); refresh() }} />}
    </div>
  )
})

const METHOD_WORDS = { squash: 'Squash merge', merge: 'Merge', rebase: 'Rebase and merge' } as const

/** Merging can't be undone, so the card asks first, with the pull request page's words; the merge is at the head it showed. */
function MergeDialog({ detail, target, method, close, onMerged }: { detail: PrDetailResult; target: PrTarget; method?: 'squash' | 'merge' | 'rebase'; close: () => void; onMerged: () => void }) {
  const t = useTheme()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pr = detail.pull_request
  const merge = async () => {
    setBusy(true); setError(null)
    try {
      await prCall(target.projectId, 'github.pr.action', { project_id: target.projectId, number: target.number, action: 'merge', head_sha: detail.head_sha, body: '', inline_comments: [], ...(method ? { merge_method: method } : {}), ...(target.repo ? { repo: target.repo } : {}) })
      onMerged()
    } catch (e) { setError(problemLine(e, { action: 'merge the pull request' })); setBusy(false) }
  }
  return <Dialog instant={getNav().keyboardNav} testId="pr-card-confirm" onClose={() => { if (!busy) close() }}>
    <DialogHeader title="Merge pull request?" description={`${METHOD_WORDS[method ?? 'squash']} #${pr.number} at the reviewed head into ${pr.base}. The branch stays available.`} onClose={() => { if (!busy) close() }} />
    {error && <div style={{ padding: 16 }}><Label color={t.red}>{error}</Label></div>}
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: 16 }}>
      <Button size="lg" disabled={busy} onClick={close}>Cancel</Button>
      <Button size="lg" variant="primary" testId="pr-card-confirm-submit" busy={busy} onClick={() => void merge()}>Merge pull request</Button>
    </div>
  </Dialog>
}
