// The GPUIX kit gallery window: `KIT_SECTION=<name>` picks the section (`src/kit/gallery`). 1280 x 820, opaque,
// the desktop's `bg-background`, like `visual/kit/gallery.tsx` renders it.
import '../src/native/local-build.ts'
import { render, useGpuixRequired } from '@gpuix/react'
import { readFileSync } from 'node:fs'
import { useEffect, useState, type ReactNode } from 'react'
import { gallery } from '../src/kit/gallery/index.tsx'
import { installFrameSource } from '../src/native/frame.ts'
import { installUiFont } from '../src/platform/fonts.ts'
import { setOsHost } from '../src/platform/os.ts'
import { ThemeProvider, useMaterial, useTheme } from '../src/ui.tsx'

function Ready({ children }: { children: ReactNode }) {
  const renderer = useGpuixRequired()
  const [ready, setReady] = useState(false)
  // The addon's OS bindings and the bundled faces as `main.tsx` registers them, so a section's Copy reaches the clipboard the way
  // the app's does and its text has the app's weights (off macOS a system sans often has no medium or semibold).
  useEffect(() => {
    setOsHost(renderer)
    installFrameSource(renderer)
    if (process.platform !== 'darwin') for (const file of ['JetBrainsMono-Regular.ttf', 'JetBrainsMono-Medium.ttf']) renderer.registerFont?.(readFileSync(new URL(`../src/assets/fonts/${file}`, import.meta.url)))
    installUiFont(renderer)
    setReady(true)
  }, [renderer])
  return ready ? children : null
}

/** `KIT_GLASS=1` (with `KYBERN_WINDOW_MATERIAL=window`): the window is glass, so the frame is the material's coat over a two-tone wallpaper, as the desktop would show through. */
const GLASS = process.env.KIT_GLASS === '1'
/** `KIT_SIZE=<width>x<height>` for a section taller than the default 1280 x 820 (the Usage report). */
const [WIDTH, HEIGHT] = (process.env.KIT_SIZE ?? '1280x820').split('x').map(Number) as [number, number]

function Frame() {
  const t = useTheme()
  const m = useMaterial()
  const Section = gallery[process.env.KIT_SECTION ?? 'hello']
  return (
    <div testId="app-ready" style={{ width: WIDTH, height: HEIGHT, position: 'relative', overflow: 'hidden', backgroundColor: GLASS ? (t.variant === 'dark' ? '#1b2a3a' : '#c9d9ee') : t.v('--background') }}>
      {GLASS && <div style={{ position: 'absolute', left: WIDTH / 2, top: 0, width: WIDTH / 2, height: HEIGHT, backgroundColor: t.variant === 'dark' ? '#3a2a1b' : '#eed9c4' }} />}
      <div style={{ position: 'absolute', left: 0, top: 0, width: WIDTH, height: HEIGHT, backgroundColor: GLASS ? m.content : undefined }}>{Section ? <Section /> : null}</div>
    </div>
  )
}

render(<ThemeProvider><Ready><Frame /></Ready></ThemeProvider>, {
  title: 'kit gallery',
  width: WIDTH,
  height: HEIGHT,
  windowBackground: GLASS ? 'blurred' : 'opaque',
  focus: process.env.GPUIX_BACKGROUND !== '1',
})
