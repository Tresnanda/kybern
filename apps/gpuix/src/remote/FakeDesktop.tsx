// The still picture that stands in for a desktop's video: a browser with a settings page of a made-up shop, and a terminal. It is
// drawn, not loaded, so it is sharp at every size and has nobody's content in it. Only fixtures use it.
import type { StyleDesc } from '@gpuix/react'
import { FONT_MONO } from '../theme.ts'
import { Label } from '../ui.tsx'
import type { Picture } from './store.ts'

const INK = '#1c1e22', SOFT = '#6a7079', LINE = '#e3e5e9', PAGE = '#ffffff', BAR = '#eef0f3'

export const FakeDesktop: Picture = ({ width, height, screen }) => {
  const s = width / screen.width
  const u = (value: number) => value * s
  const W = screen.width, H = screen.height, tall = W < H
  const text = (value: string, size: number, color = INK, weight = 400, font?: string, style: StyleDesc = {}) => <Label color={color} size={u(size)} lineHeight={u(size * 1.4)} weight={weight as 400} {...(font ? { font } : {})} style={{ whiteSpace: 'nowrap', flexShrink: 0, ...style }}>{value}</Label>
  const box = (style: StyleDesc): StyleDesc => ({ display: 'flex', flexShrink: 0, ...style })
  const web = tall ? { x: 24, y: 52, w: W - 48, h: H * 0.58 } : { x: 40, y: 56, w: Math.min(W * 0.66, W - 320), h: H - 116 }
  const term = tall ? { x: 24, y: H * 0.58 + 76, w: W - 48, h: H - H * 0.58 - 100 } : { x: web.x + web.w - 90, y: H * 0.46, w: W - (web.x + web.w - 90) - 36, h: H * 0.54 - 44 }
  const field = (label: string, value: string) => <div style={box({ flexDirection: 'column', gap: u(6) })}>
    {text(label, 12, SOFT)}
    <div style={box({ alignItems: 'center', height: u(34), paddingLeft: u(11), borderRadius: u(7), borderWidth: 1, borderColor: LINE })}>{text(value, 13)}</div>
  </div>
  const lines: [string, string][] = [['$ pnpm test settings', '#e6e8eb'], ['', ''], [' RUN  settings', '#8b93a0'], [' ✓ shows the store name', '#7fc58f'], [' ✓ saves the currency', '#7fc58f'], [' ✓ refuses an empty address', '#7fc58f'], ['', ''], [' Tests  3 passed', '#e6e8eb'], ['$ ▍', '#e6e8eb']]
  const nav = ['Overview', 'Orders', 'Products', 'Customers', 'Settings']
  const windowBox = (at: { x: number; y: number; w: number; h: number }, color: string): StyleDesc => ({ position: 'absolute', left: u(at.x), top: u(at.y), width: u(at.w), height: u(at.h), display: 'flex', flexDirection: 'column', borderRadius: u(10), overflow: 'hidden', backgroundColor: color, boxShadow: { offsetX: 0, offsetY: u(10), blurRadius: u(30), spreadRadius: 0, color: 'rgba(10, 16, 28, 0.35)' } })
  return <div style={{ position: 'relative', width, height, overflow: 'hidden', background: { type: 'linear-gradient', angle: 160, stops: [{ color: '#5d7486', position: 0 }, { color: '#34424f', position: 1 }] } }}>
    <div style={{ position: 'absolute', left: 0, top: 0, width, height: u(30), display: 'flex', alignItems: 'center', paddingLeft: u(14), paddingRight: u(14), gap: u(18), backgroundColor: '#1b2026' }}>
      {text('Applications', 12, '#d9dde2', 500)}{text('Browser', 12, '#99a1ab')}<div style={{ flexGrow: 1 }} />{text('21:45', 12, '#d9dde2')}
    </div>
    <div style={windowBox(web, PAGE)}>
      <div style={box({ alignItems: 'center', height: u(42), gap: u(12), paddingLeft: u(14), paddingRight: u(14), backgroundColor: BAR, borderBottomWidth: 1, borderColor: LINE })}>
        <div style={box({ gap: u(7) })}>{['#c9ced5', '#c9ced5', '#c9ced5'].map((color, i) => <div key={i} style={box({ width: u(11), height: u(11), borderRadius: u(6), backgroundColor: color })} />)}</div>
        <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', height: u(27), paddingLeft: u(12), borderRadius: u(7), backgroundColor: PAGE }}>{text('localhost:3000/settings', 12, SOFT)}</div>
      </div>
      <div style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
        <div style={box({ flexDirection: 'column', width: u(168), paddingTop: u(20), paddingLeft: u(12), paddingRight: u(12), gap: u(2), borderRightWidth: 1, borderColor: LINE })}>
          <div style={box({ paddingLeft: u(10), paddingBottom: u(14) })}>{text('Acme', 16, INK, 700)}</div>
          {nav.map((item) => <div key={item} style={box({ alignItems: 'center', height: u(32), paddingLeft: u(10), borderRadius: u(7), ...(item === 'Settings' ? { backgroundColor: '#eceef1' } : {}) })}>{text(item, 13, item === 'Settings' ? INK : SOFT, 500)}</div>)}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, padding: u(30), gap: u(18) }}>
          {text('Settings', 24, INK, 700)}
          <div style={box({ flexDirection: 'column', gap: u(16), width: u(Math.min(380, web.w - 240)) })}>
            {field('Store name', 'Acme Supply')}{field('Email', 'hello@acme.example')}{field('Currency', 'Euro')}{field('Address', '12 Harbour Street')}
            <div style={box({ alignItems: 'center', justifyContent: 'center', width: u(88), height: u(34), borderRadius: u(7), backgroundColor: '#1f7a57' })}>{text('Save', 13, '#ffffff', 600)}</div>
          </div>
        </div>
      </div>
    </div>
    <div style={windowBox(term, '#14171b')}>
      <div style={box({ alignItems: 'center', height: u(30), paddingLeft: u(14), backgroundColor: '#1f242a' })}>{text('Terminal', 12, '#a4abb5')}</div>
      <div style={{ display: 'flex', flexDirection: 'column', padding: u(14), gap: u(3) }}>{lines.map(([line, color], i) => <div key={i} style={box({ height: u(20) })}>{line ? text(line, 13, color, 400, FONT_MONO) : null}</div>)}</div>
    </div>
  </div>
}
