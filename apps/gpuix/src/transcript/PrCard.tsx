// A pull request the turn created or pushed to (`pull_request_linked`, #297 §6), drawn under the turn like the edited-files card:
// GitHub's glyph in the state's colour, the title, then one quiet line of what decides whether it can merge (the checks, the
// review, the size). The card itself opens the pull request, so Merge is its one button. The pull request is read
// with `github.pr.detail` from the project that owns its repository, once per card mount, and kept per pull request so a
// remounted row (virtual list, reload) draws at once. It reads again when a row mounts or the window shows after a minute,
// on Try again, and after a merge.
import { GitMergeIcon, GitPullRequestClosedIcon, GitPullRequestDraftIcon, GitPullRequestIcon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { assessPullRequest, checksBrief, checksDotLabel, PR_STATE_WORDS, resolvePrStateKind, type PrStateKind } from '../../../../packages/kybern-client/src/pullRequests.ts'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { PrChecksSummary, PrDetailResult, PullRequestLink } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { glyph, Icon } from '../icons.tsx'
import { popTransform } from '../kit/Pop.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { Dialog } from '../nav/overlay.tsx'
import { DialogHeader } from '../kit/Dialog.tsx'
import { getNav } from '../nav/store.ts'
import { raisedRim, useGlass } from '../platform/glass.ts'
import { onWindowVisibility } from '../native/visibility.ts'
import { problemLine } from '../problems/describe.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { prCall } from '../pulls/client.ts'
import { G } from '../pulls/detail/glyphs.ts'
import { DiffStat } from '../pulls/list/parts.tsx'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { openPullTab } from '../pulls/openTab.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import type { PrTarget } from '../pulls/tabTargets.ts'
import { usePaneAccess, useApp } from '../state.ts'
import { over, type Theme } from '../theme.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { alpha, fg, muted, TEXT } from './kit.tsx'

const EXTERNAL = glyph(LinkSquare02Icon)
const STATE_GLYPHS: Record<PrStateKind, string> = { open: glyph(GitPullRequestIcon), draft: glyph(GitPullRequestDraftIcon), conflicts: G.conflict, merged: glyph(GitMergeIcon), closed: glyph(GitPullRequestClosedIcon) }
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

/** The state's colour, as the pull requests page draws it: open green, merged in the link colour, conflicts red, draft and closed quiet. */
function stateColor(t: Theme, kind: PrStateKind): string {
  return kind === 'open' ? t.green : kind === 'merged' ? t.merged : kind === 'conflicts' ? t.red : t.textSecondary
}

/** How often a known state changed while this card was shown; the first answer (null → open) is not a change. */
function useStateChanges(kind: PrStateKind | null): number {
  const last = useRef(kind)
  const changes = useRef(0)
  if (kind && last.current && kind !== last.current) changes.current++
  if (kind) last.current = kind
  return changes.current
}

/** The state's glyph. It pops once when the state changes while the card is shown (a merge). */
function StateGlyph({ kind }: { kind: PrStateKind | null }) {
  const t = useTheme()
  const pops = useStateChanges(kind)
  const pop = pops ? popTransform() : undefined
  const paint = pop ? { ...pop, generation: pops } : { initial: false as const, animate: { scale: 1, opacity: 1 }, transition: { duration: 0 }, generation: 0 }
  return <div testId="pr-card-state" paintTransform={paint} style={{ width: 14, height: TEXT.lineHeight, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
    <Icon source={STATE_GLYPHS[kind ?? 'open']} size={14} color={kind ? stateColor(t, kind) : t.textTertiary} />
  </div>
}

/** One fact: a glyph in its colour and two or three quiet words. */
function Fact({ testId, glyph, color, label, children }: { testId: string; glyph: string; color: string; label?: string; children: string }) {
  const t = useTheme()
  return <div testId={testId} aria-label={label} style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
    <Icon source={glyph} size={12} color={color} />
    <Label color={t.textSecondary} size={12} lineHeight={16}>{children}</Label>
  </div>
}

/** The checks in two or three words. Nothing when none ran. */
function Checks({ summary }: { summary: PrChecksSummary | undefined }) {
  const t = useTheme()
  const brief = checksBrief(summary)
  if (!summary || !brief) return null
  const look = { failed: [G.xCircle, t.red], pending: [G.running, t.warning], passed: [G.checkCircle, t.green], skipped: [G.skip, t.textTertiary] } as const
  const [glyph, color] = look[brief.outcome]
  return <Fact testId="pr-card-checks" glyph={glyph} color={color} label={checksDotLabel(summary)}>{brief.label}</Fact>
}

const REVIEW = {
  APPROVED: { glyph: G.reviewOk, word: 'Approved', tone: 'green' },
  CHANGES_REQUESTED: { glyph: G.reviewX, word: 'Changes requested', tone: 'red' },
  REVIEW_REQUIRED: { glyph: G.message, word: 'Needs review', tone: 'quiet' },
} as const

function Review({ decision }: { decision: string | undefined }) {
  const t = useTheme()
  const review = REVIEW[(decision ?? '').toUpperCase() as keyof typeof REVIEW]
  if (!review) return null
  const color = review.tone === 'green' ? t.green : review.tone === 'red' ? t.red : t.textTertiary
  return <Fact testId="pr-card-review" glyph={review.glyph} color={color}>{review.word}</Fact>
}

export const PrCard = memo(function PrCard({ link }: { link: PullRequestLink }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const { entry, refresh } = usePull(link)
  const [confirming, setConfirming] = useState(false)
  const detail = entry?.detail
  const pr = detail?.pull_request
  const target = entry?.target ?? null
  const assessment = useMemo(() => detail ? assessPullRequest(detail) : null, [detail])
  const canMerge = !!detail && pr?.state === 'OPEN' && assessment?.primary.kind === 'merge' && detail.viewer?.can_merge !== false
  const kind = pr ? resolvePrStateKind(pr, detail?.merge_state_status ?? pr.merge_state_status) : null
  const border = t.variant === 'dark' ? alpha(t.borderLight, 0.55) : t.borderLight
  const radius = 10.4
  const title = pr?.title ?? `${link.owner}/${link.repo}`
  const loading = !pr && !entry?.error
  const [hover, setHover] = useState(false)
  const open = () => {
    if (!target) openUrl(link.url)
    else if (!openTabFromPane(pane.id, { kind: 'pr', ...target })) openPullTab(target)
  }
  const band = g.on ? g.band : over(alpha(t.codeSurface, 0.4), t.surface)
  return (
    <div testId="pr-card" style={{ position: 'relative', display: 'flex', flexDirection: 'column', marginTop: 8, marginBottom: 4, borderRadius: radius, overflow: 'hidden', borderWidth: 1, borderColor: raisedRim(g, border), backgroundColor: g.on ? g.raised : undefined }}>
      <GlassEdge radius={radius} color={g.highlight} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingRight: 12, backgroundColor: band }}>
        <div testId="pr-card-open" role="button" tabIndex={0} aria-label={`Open pull request ${link.number}, ${title}`} onClick={open}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') open() }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
          style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flexGrow: 1, flexShrink: 1, minWidth: 0, paddingLeft: 12, paddingTop: 6, paddingBottom: 6, cursor: 'pointer' }}>
          <StateGlyph kind={kind} />
          <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            <Label color={fg(t, hover ? 1 : 0.92)} lineHeight={TEXT.lineHeight} truncate>{title}</Label>
            <div testId="pr-card-facts" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, height: 16 }}>
              <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{`#${link.number}`}</Label>
              {/* The glyph says open; every other state is news. */}
              {kind && kind !== 'open' && <Label color={stateColor(t, kind)} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{PR_STATE_WORDS[kind]}</Label>}
              {pr?.state === 'OPEN' && <Checks summary={pr.checks_summary} />}
              {pr?.state === 'OPEN' && !pr.is_draft && <Review decision={pr.review_decision} />}
              {pr && <DiffStat additions={pr.additions} deletions={pr.deletions} />}
              {loading && <Skeleton width={140} height={10} radius={5} still />}
            </div>
          </div>
        </div>
        {canMerge && <Button testId="pr-card-merge" size="sm" onClick={() => setConfirming(true)}>Merge</Button>}
        <IconButton testId="pr-card-github" label="Open on GitHub" icon={EXTERNAL} size="sm" onClick={() => openUrl(link.url)} />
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
  return <Dialog busy={busy} instant={getNav().keyboardNav} testId="pr-card-confirm" onClose={() => { if (!busy) close() }}>
    <DialogHeader title="Merge pull request?" description={`${METHOD_WORDS[method ?? 'squash']} #${pr.number} at the reviewed head into ${pr.base}. The branch stays available.`} onClose={() => { if (!busy) close() }} />
    {error && <div style={{ padding: 16 }}><Label color={t.red}>{error}</Label></div>}
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: 16 }}>
      <Button size="lg" disabled={busy} onClick={close}>Cancel</Button>
      <Button size="lg" variant="primary" testId="pr-card-confirm-submit" busy={busy} onClick={() => void merge()}>Merge pull request</Button>
    </div>
  </Dialog>
}
