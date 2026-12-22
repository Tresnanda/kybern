// The app's own faces for a fixture window (`main.tsx` installs them in the app), so the weights in a screenshot are the ones
// people see. Children draw once the faces are in.
import { readFileSync } from 'node:fs'
import { useGpuix } from '@gpuix/react'
import { useEffect, useState, type ReactNode } from 'react'
import { installUiFont } from '../platform/fonts.ts'

export function WithFonts({ children }: { children: ReactNode }) {
  const renderer = useGpuix()?.renderer
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (!renderer) return
    if (process.platform !== 'darwin') for (const file of ['JetBrainsMono-Regular.ttf', 'JetBrainsMono-Medium.ttf']) renderer.registerFont?.(readFileSync(new URL(`../assets/fonts/${file}`, import.meta.url)))
    installUiFont(renderer)
    setReady(true)
  }, [renderer])
  return ready ? children : null
}
