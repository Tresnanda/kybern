// The agent's mark beside its pointer or fingertip in a stream's web view, as `ProviderMark` draws it, and the colours around it.
import { PROVIDER_IMAGES, PROVIDER_VECTORS } from '../../providerMarks.ts'
import type { Theme } from '../../theme.ts'
import type { Stream } from './stream.ts'

/** Dresses the streams of one kind of screen, and again once the agent or the theme is another. */
export function dresser(streamOf: (id: string) => Stream | null | undefined) {
  let now: Theme | null = null
  const dressed = new Map<string, { provider?: string; theme: Theme }>()
  const dress = (id: string) => {
    const stream = streamOf(id), theme = now
    if (!stream || !theme) return
    const provider = stream.view.agent?.provider, known = dressed.get(id)
    if (known && known.provider === provider && known.theme === theme) return
    dressed.set(id, { provider, theme })
    void markOf(provider, theme).then((mark) => stream.look({ mark, background: theme.content, popover: theme.popover, text: theme.text }))
  }
  return { dress, forget: (id: string) => void dressed.delete(id), theme: (id: string, theme: Theme) => { now = theme; dress(id) } }
}

async function markOf(kind: string | undefined, t: Theme): Promise<string> {
  if (!kind) return ''
  const image = kind === 'opencode' ? PROVIDER_IMAGES.opencode[t.variant] : kind === 'omp' || kind === 'antigravity' ? PROVIDER_IMAGES[kind] : null
  if (image) return `<img alt="" width="13" height="13" src="data:image/png;base64,${Buffer.from(await Bun.file(image).arrayBuffer()).toString('base64')}">`
  const vector = PROVIDER_VECTORS[kind]
  if (!vector) return ''
  const colour = kind === 'claude-code' ? '#D97757' : t.text
  return `<span style="width:13px;height:13px;background:${colour};-webkit-mask:url(data:image/svg+xml;base64,${Buffer.from(vector).toString('base64')}) center/contain no-repeat"></span>`
}
