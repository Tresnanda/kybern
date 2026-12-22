// Pure geometry for `Chart` and `Drawing`: scales, axis ticks, SVG path data and the SVG documents GPUI draws.
//
// GPUI paints an `<svg source>` as a mask tinted with the element's `color` (resvg rasterises it at the element's size and
// caches the result), so one document is one colour: a chart draws one document per series, a drawing one per colour it
// uses, stacked in the same box. A theme switch only changes the tint, never the raster.

export type Point = { x: number; y: number }

/** Round, readable ticks covering [min, max]: 0 is included when the data starts near it. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1]
  if (min === max) { const pad = Math.abs(min) * 0.1 || 1; min -= pad; max += pad }
  const span = max - min
  const raw = span / Math.max(1, count)
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map(m => m * power).find(s => s >= raw) ?? 10 * power
  const start = Math.floor(min / step) * step
  const out: number[] = []
  for (let v = start; v <= max + step * 0.5 && out.length < 12; v += step) out.push(Number(v.toFixed(10)))
  if (out[out.length - 1]! < max) out.push(Number((out[out.length - 1]! + step).toFixed(10)))
  return out
}

/** The round ticks that waste the least of the plot: at most `most` intervals, fewest when two sets fit as well. */
export function fittingTicks(min: number, max: number, most: number): number[] {
  let best: number[] | null = null
  const span = (t: number[]) => t[t.length - 1]! - t[0]!
  for (let count = 2; count <= most; count++) {
    const ticks = niceTicks(min, max, count)
    if (ticks.length - 1 > most) continue
    if (!best || span(ticks) < span(best) * 0.9) best = ticks
  }
  return best ?? niceTicks(min, max, most)
}

export function tickLabel(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${trim(value / 1e9)}B`
  if (abs >= 1e6) return `${trim(value / 1e6)}M`
  if (abs >= 1e4) return `${trim(value / 1e3)}k`
  return trim(value)
}
const trim = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toFixed(2))))

const f = (v: number) => (Math.round(v * 100) / 100).toString()

/** A polyline through the points, skipping gaps (NaN) as breaks. */
export function linePath(points: (Point | null)[]): string {
  let d = '', pen = false
  for (const p of points) {
    if (!p) { pen = false; continue }
    d += `${pen ? 'L' : 'M'}${f(p.x)} ${f(p.y)}`
    pen = true
  }
  return d
}

/** The curve from the first point of a run on: cubic, through every point and never past one (monotone, Fritsch and Carlson), so
 *  it shows no peak that was not measured. Points must run left to right; two of them make a straight line. */
export function curveTo(run: readonly Point[]): string {
  const n = run.length
  if (n < 3 || run.some((p, i) => i > 0 && p.x <= run[i - 1]!.x)) return run.slice(1).map(p => `L${f(p.x)} ${f(p.y)}`).join('')
  const slope = run.slice(1).map((p, i) => (p.y - run[i]!.y) / (p.x - run[i]!.x))
  const at = run.map((_, i) => {
    if (i === 0) return slope[0]!
    if (i === n - 1) return slope[n - 2]!
    const a = slope[i - 1]!, b = slope[i]!
    if (a * b <= 0) return 0
    const h0 = run[i]!.x - run[i - 1]!.x, h1 = run[i + 1]!.x - run[i]!.x
    return (3 * (h0 + h1)) / ((2 * h1 + h0) / a + (h1 + 2 * h0) / b)
  })
  return run.slice(1).map((p, i) => { const q = run[i]!, h = (p.x - q.x) / 3; return `C${f(q.x + h)} ${f(q.y + at[i]! * h)} ${f(p.x - h)} ${f(p.y - at[i + 1]! * h)} ${f(p.x)} ${f(p.y)}` }).join('')
}

/** `linePath` as a curve. */
export function smoothPath(points: (Point | null)[]): string {
  let d = '', run: Point[] = []
  const close = () => { if (run.length) d += `M${f(run[0]!.x)} ${f(run[0]!.y)}${curveTo(run)}`; run = [] }
  for (const p of points) { if (p) run.push(p); else close() }
  close()
  return d
}

/** The area under each unbroken run of points, down to `base`. */
export function areaPath(points: (Point | null)[], base: number, smooth = false): string {
  let d = ''
  let run: Point[] = []
  const close = () => {
    if (run.length > 1) d += `M${f(run[0]!.x)} ${f(base)}` + (smooth ? `L${f(run[0]!.x)} ${f(run[0]!.y)}${curveTo(run)}` : run.map(p => `L${f(p.x)} ${f(p.y)}`).join('')) + `L${f(run[run.length - 1]!.x)} ${f(base)}Z`
    run = []
  }
  for (const p of points) { if (p) run.push(p); else close() }
  close()
  return d
}

/** The band between an upper and a lower line (a stacked area's series), same x at each index. */
export function bandPath(upper: (Point | null)[], lower: Point[]): string {
  const pairs = upper.flatMap((p, i) => (p ? [{ p, q: lower[i]! }] : []))
  if (pairs.length < 2) return ''
  return `M${f(pairs[0]!.p.x)} ${f(pairs[0]!.p.y)}` + pairs.slice(1).map(({ p }) => `L${f(p.x)} ${f(p.y)}`).join('')
    + [...pairs].reverse().map(({ q }) => `L${f(q.x)} ${f(q.y)}`).join('') + 'Z'
}

/** One slice of a pie or donut, angles in radians clockwise from 12 o'clock. */
export function arcPath(cx: number, cy: number, r: number, inner: number, start: number, end: number): string {
  const sweep = Math.min(end - start, Math.PI * 2 - 1e-4)
  const at = (radius: number, angle: number) => `${f(cx + radius * Math.sin(angle))} ${f(cy - radius * Math.cos(angle))}`
  const large = sweep > Math.PI ? 1 : 0
  const e = start + sweep
  if (inner <= 0) return `M${f(cx)} ${f(cy)}L${at(r, start)}A${f(r)} ${f(r)} 0 ${large} 1 ${at(r, e)}Z`
  return `M${at(r, start)}A${f(r)} ${f(r)} 0 ${large} 1 ${at(r, e)}L${at(inner, e)}A${f(inner)} ${f(inner)} 0 ${large} 0 ${at(inner, start)}Z`
}

/** A one-colour SVG document of `width` × `height` px over the `viewBox` (default: the same size). */
export function svgDoc(width: number, height: number, body: string, viewBox = `0 0 ${f(width)} ${f(height)}`): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${f(width)}" height="${f(height)}" viewBox="${viewBox}" fill="none">${body}</svg>`
}

/** Path data as the SVG grammar spells it and nothing else (no `url(…)`, no entities). */
export function safePathData(d: string): string | null {
  const trimmed = d.trim()
  return trimmed.length <= 8192 && /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+\-eE]*$/.test(trimmed) ? trimmed : null
}

/** `translate(10 20) rotate(45) scale(2)`, numbers only. */
export function safeTransform(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length <= 256 && /^((translate|rotate|scale)\(\s*-?[\d.]+(?:[\s,]+-?[\d.]+){0,2}\s*\)\s*)*$/.test(trimmed) ? trimmed : null
}

/** A 2D affine matrix [a b c d e f] (x' = a x + c y + e, y' = b x + d y + f). */
export type Matrix = [number, number, number, number, number, number]
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
]
/** The matrix of a (safe) transform list, composed after `parent`. */
export function transformMatrix(parent: Matrix, transform: string | null): Matrix {
  if (!transform) return parent
  let m = parent
  for (const [, name, args] of transform.matchAll(/(translate|rotate|scale)\(([^)]*)\)/g)) {
    const n = args!.split(/[\s,]+/).filter(Boolean).map(Number)
    if (name === 'translate') m = multiply(m, [1, 0, 0, 1, n[0] ?? 0, n[1] ?? 0])
    else if (name === 'scale') m = multiply(m, [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0])
    else {
      const a = ((n[0] ?? 0) * Math.PI) / 180, cx = n[1] ?? 0, cy = n[2] ?? 0
      m = multiply(m, [1, 0, 0, 1, cx, cy])
      m = multiply(m, [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0])
      m = multiply(m, [1, 0, 0, 1, -cx, -cy])
    }
  }
  return m
}
export const apply = (m: Matrix, p: Point): Point => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] })

/** Escape text for an SVG attribute. */
export const attr = (value: string) => value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
