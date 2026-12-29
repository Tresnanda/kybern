// What an agent wants to put on GitHub: the pull request's title, the branches and its text. The text is an agent's: it is drawn
// like its messages, clamped when long, and opens to all of it, so nothing goes out that couldn't be read here.
import { longPullRequestBody, type PullRequestCardInput } from '../../../../packages/kybern-client/src/sandboxAgents.ts'
import { shortBranch } from '../../../../packages/kybern-client/src/delegations.ts'
import { EDGE_FADE } from '../native/local-build.ts'
import { FONT_MONO, type Theme } from '../theme.ts'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { Label } from '../ui.tsx'
import { ExpandLink, useCardTokens, useExpandShortcut, Well } from './Card.tsx'

const CLAMPED = 104
const OPEN = 320

/** The chat's Markdown a size down, its headings no louder than the pull request's own title. One object per theme, so the text isn't laid out again. */
const quiet = new WeakMap<Theme, ReturnType<typeof cachedMarkdownTheme>>()
function quietMarkdown(t: Theme) {
  const known = quiet.get(t)
  if (known) return known
  const base = cachedMarkdownTheme(t)
  const sizes = [14, 14, 13, 13, 13, 13], lines = sizes.map(() => 20)
  const next = {
    ...base,
    markdown: { ...base.markdown, headingSizes: sizes, headingLineHeights: lines, headingWeights: sizes.map(() => 600), headingMarginTop: 0.9, headingMarginBottom: 0.2 },
    metrics: { ...base.metrics, mdTextSize: 13, mdLineHeight: 20, mdBlockGap: 8, mdHeadingSizes: sizes.slice(0, 4), mdHeadingLineHeights: lines.slice(0, 4) },
  } as typeof base
  quiet.set(t, next)
  return next
}

export function PullRequestWell({ pull, expanded, onToggle }: { pull: PullRequestCardInput; expanded: boolean; onToggle: () => void }) {
  const k = useCardTokens()
  const long = longPullRequestBody(pull.body)
  const clamped = long && !expanded
  useExpandShortcut(long, onToggle)
  return (
    <Well style={{ paddingLeft: 12, paddingTop: 10, paddingBottom: 10 }}>
      <text testId="pull-request-title" style={{ color: k.t.text, fontSize: 13, lineHeight: 18, fontWeight: 600, fontFamily: '.SystemUIFont', minWidth: 0, userSelect: 'text' }}>{pull.title}</text>
      <div testId="pull-request-branches" aria-label={`${pull.branch} into ${pull.base}`} style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, minWidth: 0 }}>
        <Label color={k.t.textSecondary} size={11.5} lineHeight={17} font={FONT_MONO} truncate>{shortBranch(pull.branch)}</Label>
        <Label color={k.t.textTertiary} size={12} lineHeight={17} style={{ flexShrink: 0 }}>into</Label>
        <Label color={k.t.textSecondary} size={11.5} lineHeight={17} font={FONT_MONO} style={{ flexShrink: 0 }}>{pull.base}</Label>
      </div>
      {pull.body && (
        <div testId="pull-request-body" edgeFade={clamped && EDGE_FADE ? { bottom: 30 } : undefined}
          style={{ display: 'flex', flexDirection: 'column', minWidth: 0, marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderColor: k.wellRim, ...(clamped ? { maxHeight: CLAMPED, overflow: 'hidden' } : { maxHeight: OPEN, overflowY: 'scroll', marginBottom: 6 }) }}>
          <FencedMarkdown source={pull.body} theme={quietMarkdown(k.t)} style={{ color: k.t.text, userSelect: 'text' }} />
        </div>
      )}
      {long && <ExpandLink testId="approval-expand" expanded={expanded} label="Show more" onClick={onToggle} />}
    </Well>
  )
}
