// The still pictures that stand in for a phone's video: a home screen with plain icons, and a made-up shop's app. Only fixtures use
// them.
import type { StyleDesc } from '@gpuix/react'
import { Label } from '../ui.tsx'
import type { Picture } from './store.ts'

const draw = (width: number, screen: { width: number }) => {
  const s = width / screen.width
  const u = (value: number) => value * s
  return {
    u,
    text: (value: string, size: number, color: string, weight = 400, style: StyleDesc = {}) => <Label color={color} size={u(size)} lineHeight={u(size * 1.35)} weight={weight as 400} style={{ whiteSpace: 'nowrap', flexShrink: 0, ...style }}>{value}</Label>,
  }
}

const APPS: [string, string][] = [['Calendar', '#e8674f'], ['Photos', '#e0a23a'], ['Maps', '#58a874'], ['Weather', '#4f93d6'], ['Notes', '#d9b64a'], ['Clock', '#3b3f47'], ['Music', '#cf5c86'], ['Files', '#4f7fd6'], ['Wallet', '#4b515b'], ['Health', '#d9667a'], ['Settings', '#868d98'], ['Acme', '#1f7a57']]
const DOCK = ['#58a874', '#4f93d6', '#e6e8eb', '#7a6bd0']

/** A home screen, with a pill for the camera or a dot. */
export const homeScreen = (camera: 'pill' | 'dot'): Picture => ({ width, height, screen }) => {
  const { u, text } = draw(width, screen)
  const side = 28, tile = 60, gap = (screen.width - 2 * side - 4 * tile) / 3
  const icon = (color: string) => <div style={{ width: u(tile), height: u(tile), borderRadius: u(camera === 'pill' ? 15 : 30), backgroundColor: color, flexShrink: 0 }} />
  return <div style={{ position: 'relative', width, height, overflow: 'hidden', background: { type: 'linear-gradient', angle: 170, stops: [{ color: '#7f9bb0', position: 0 }, { color: '#33475a', position: 1 }] } }}>
    <Status width={width} screen={screen} camera={camera} color="#ffffff" />
    <div style={{ position: 'absolute', left: u(side), top: u(84), width: u(screen.width - 2 * side), display: 'flex', flexWrap: 'wrap', gap: u(gap) }}>
      {APPS.map(([name, color]) => <div key={name} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: u(tile), height: u(tile + 12), gap: u(6), flexShrink: 0 }}>{icon(color)}{text(name, 11.5, '#ffffff', 500)}</div>)}
    </div>
    <div style={{ position: 'absolute', left: u(12), bottom: u(12), width: u(screen.width - 24), height: u(88), borderRadius: u(30), display: 'flex', alignItems: 'center', gap: u(gap), paddingLeft: u(side - 12), backgroundColor: 'rgba(255, 255, 255, 0.24)' }}>{DOCK.map((color) => <div key={color}>{icon(color)}</div>)}</div>
  </div>
}

/** A shop's app: the page an agent is testing. */
export const shopApp = (camera: 'pill' | 'dot'): Picture => ({ width, height, screen }) => {
  const { u, text } = draw(width, screen)
  const INK = '#1c1e22', SOFT = '#6a7079', LINE = '#e6e8eb'
  const items: [string, string, string][] = [['Canvas bag', '€24.00', '#d8c7a8'], ['Enamel mug', '€12.50', '#a9c0c9'], ['Wool blanket', '€68.00', '#c9a9a0']]
  const row = (label: string, value: string, strong = false) => <div style={{ display: 'flex', alignItems: 'center' }}>{text(label, 15, strong ? INK : SOFT, strong ? 600 : 400)}<div style={{ flexGrow: 1 }} />{text(value, 15, INK, strong ? 600 : 400)}</div>
  return <div style={{ position: 'relative', width, height, overflow: 'hidden', backgroundColor: '#ffffff' }}>
    <Status width={width} screen={screen} camera={camera} color={INK} />
    <div style={{ position: 'absolute', left: u(20), top: u(72), width: u(screen.width - 40), display: 'flex', flexDirection: 'column', gap: u(18) }}>
      {text('Cart', 30, INK, 700)}
      {items.map(([name, price, color]) => <div key={name} style={{ display: 'flex', alignItems: 'center', gap: u(14), paddingBottom: u(16), borderBottomWidth: 1, borderColor: LINE }}>
        <div style={{ width: u(64), height: u(64), borderRadius: u(12), backgroundColor: color, flexShrink: 0 }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: u(3), flexGrow: 1 }}>{text(name, 16, INK, 500)}{text('1', 14, SOFT)}</div>
        {text(price, 16, INK)}
      </div>)}
      <div style={{ display: 'flex', alignItems: 'center', height: u(46), paddingLeft: u(14), paddingRight: u(14), borderRadius: u(12), borderWidth: 1, borderColor: '#cfd3d9' }}>{text('SPRING10', 15, INK)}<div style={{ flexGrow: 1 }} />{text('Apply', 15, '#1f7a57', 600)}</div>
      {row('Subtotal', '€104.50')}{row('Coupon', '−€10.45')}{row('Total', '€94.05', true)}
    </div>
    <div style={{ position: 'absolute', left: u(20), bottom: u(40), width: u(screen.width - 40), height: u(54), borderRadius: u(16), display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#1f7a57' }}>{text('Check out', 17, '#ffffff', 600)}</div>
  </div>
}

function Status({ width, screen, camera, color }: { width: number; screen: { width: number }; camera: 'pill' | 'dot'; color: string }) {
  const { u, text } = draw(width, screen)
  return <div style={{ position: 'absolute', left: 0, top: u(camera === 'pill' ? 12 : 8), width, height: u(36), display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingLeft: u(camera === 'pill' ? 46 : 24), paddingRight: u(camera === 'pill' ? 34 : 24) }}>
    {text('9:41', 16, color, 600)}
    <div style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><div style={camera === 'pill' ? { width: u(118), height: u(34), borderRadius: u(17), backgroundColor: '#000000' } : { width: u(20), height: u(20), borderRadius: u(10), backgroundColor: '#0b0c0e' }} /></div>
    <div style={{ display: 'flex', alignItems: 'center', gap: u(3), padding: u(2), width: u(27), height: u(14), borderRadius: u(4.5), borderWidth: 1, borderColor: color }}><div style={{ width: u(16), height: u(8), borderRadius: u(2.5), backgroundColor: color }} /></div>
  </div>
}
