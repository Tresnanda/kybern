// `QrCode`: dark modules on a white tile in either theme (a camera reads nothing else as surely), whole points a module, its quiet
// zone inside the tile. What it encodes may be a secret: only the picture and the reader's own copy ever hold it.
import { memo, useEffect, useMemo, useState } from 'react'
import type { UiElement } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { uiQr, uiQrCopy, uiQrName, uiQrPath, uiQrSide, UI_QR_QUIET } from '../../../../../packages/kybern-client/src/ui/qr.ts'
import { Button } from '../../kit/Button.tsx'
import { N } from '../../nav/glyphs.ts'
import { T } from '../../transcript/glyphs.ts'
import { Label, useTheme } from '../../ui.tsx'
import { TEXT_SIZE, useUi } from './context.tsx'
import { str } from './props.ts'
import { useAvailable } from './width.tsx'

/** About 5 cm on a desktop display: a phone at arm's length reads it. */
const SIDE = 208
const COPIED_MS = 1400

export const QrCode = memo(function QrCode({ node }: { node: UiElement }) {
  const t = useTheme()
  const { act, interactive } = useUi()
  const room = useAvailable()
  const value = str(node.props, 'value', ''), label = str(node.props, 'label')
  const code = useMemo(() => uiQr(value), [value])
  const [copied, setCopied] = useState(false)
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), COPIED_MS); return () => clearTimeout(timer) }, [copied])
  if (!code) return <Label color={t.textSecondary} size={TEXT_SIZE.sm.size} lineHeight={TEXT_SIZE.sm.lineHeight} style={{ whiteSpace: 'normal' }}>{value ? 'This is too long for a QR code. Ask for a shorter link.' : 'The QR code is empty.'}</Label>
  const side = uiQrSide(code, SIDE, room || SIDE), box = code.size + UI_QR_QUIET * 2
  const source = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}" shape-rendering="crispEdges"><path fill="#000" d="${uiQrPath(code)}"/></svg>`
  return <div testId={`ui-${node.id}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8, minWidth: 0 }}>
    <div role="img" aria-label={uiQrName(value, label)} style={{ display: 'flex', width: side, height: side, borderRadius: Math.min(12, (side / box) * UI_QR_QUIET), backgroundColor: '#ffffff', borderWidth: t.variant === 'dark' ? 0 : 1, borderColor: 'rgba(0, 0, 0, 0.1)' }}>
      <svg source={source} style={{ position: 'absolute', left: 0, top: 0, width: side, height: side, color: '#000000' }} />
    </div>
    {label && <Label color={t.text} size={TEXT_SIZE.sm.size} lineHeight={TEXT_SIZE.sm.lineHeight} weight={500} style={{ whiteSpace: 'normal' }}>{label}</Label>}
    <div style={{ display: 'flex', flexDirection: 'row', marginLeft: -8 }}>
      <Button variant="ghost" size="sm" swapIcon icon={copied ? N.check : T.copy} testId={`ui-${node.id}-copy`} onClick={() => { if (interactive) { act({ kind: 'copy', text: value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '') }); setCopied(true) } }}>{uiQrCopy(value)}</Button>
    </div>
  </div>
})
