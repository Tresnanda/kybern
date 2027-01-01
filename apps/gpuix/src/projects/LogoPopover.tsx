// A project's logo, chosen beside its row: the ones in its own files, then Upload and Remove. A press on a logo sets it and leaves
// the popover open, so the row beside it shows the choice; a press outside, or Escape, closes it.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { problemOf } from '../../../../packages/kybern-client/src/problem.ts'
import { foundSource, PROJECT_LOGO_COPY, PROJECT_LOGO_MAX_BYTES, PROJECT_LOGO_TYPES } from '../../../../packages/kybern-client/src/projectLogos.ts'
import type { FoundLogo, ProjectLogoSource } from '../../../../packages/kybern-client/src/types.ts'
import { popoverStyle, PopupLayer } from '../composer/Menu.tsx'
import { uploadPath } from '../composer/store.ts'
import { ErrorText } from '../kit/Dialog.tsx'
import { MENU, menuFill, MenuIcon, MenuLine, MenuLit, menuRow, MenuText } from '../kit/menuRow.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import { useApp } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { findProjectLogos, projectLogo, setProjectLogo, useProjectLogoAsset } from './logos.ts'
import { useProjectLogo } from './ProjectIcon.tsx'

const CELL = 48
const PICTURE = 28
const GAP = 4
const PER_ROW = 4
const INSET = 4
const WIDTH = PER_ROW * CELL + (PER_ROW - 1) * GAP + 2 * (INSET + MENU.pad + 1)
/** A search this short is over before the popover shows, so nothing in it moves. */
const QUICK_MS = 200

export function LogoPopover({ projectId, at, close }: { projectId: string; at: { x: number; y: number }; close: () => void }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const dark = t.variant === 'dark'
  const name = useApp((s) => s.projects.find((project) => project.id === projectId)?.name ?? '')
  const set = useProjectLogoAsset(projectId, dark) !== null
  const current = useProjectLogo(projectId)
  const asset = projectLogo(projectId)?.asset_id
  /** `null` while the files are searched. */
  const [found, setFound] = useState<FoundLogo[] | null>(null)
  const [slow, setSlow] = useState(false)
  /** The logo just pressed, until the daemon has answered. */
  const [pressed, setPressed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [wrongFile, setWrongFile] = useState(false)
  const [over, setOver] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const panel = useRef<PublicInstance | null>(null)

  useEffect(() => {
    let gone = false
    const timer = setTimeout(() => setSlow(true), QUICK_MS)
    findProjectLogos(projectId)
      .then((logos) => { if (!gone) setFound(logos) })
      .catch((error) => { if (gone) return; setFound([]); toastProblem(error, { action: 'look for logos in the project', projectId }) })
    return () => { gone = true; clearTimeout(timer) }
  }, [projectId])

  const save = async (make: () => Promise<ProjectLogoSource | null>, { picked = false, stay = false } = {}) => {
    if (busy) return
    setBusy(true); setWrongFile(false)
    try {
      await setProjectLogo(projectId, await make())
      if (!stay) setLeaving(true)
    } catch (error) {
      // The picture reads as an image by its name, but not by what is in it.
      if (picked && problemOf(error)?.kind === 'invalid_input') setWrongFile(true)
      else toastProblem(error, { action: 'save the logo', projectId })
    } finally {
      setBusy(false); setPressed(null)
    }
  }
  const upload = (paths: readonly string[] | null | undefined) => {
    const path = paths?.[0]
    if (!path || busy) return
    if (!((path.split('.').pop() ?? '').toLowerCase() in PROJECT_LOGO_TYPES) || Bun.file(path).size > PROJECT_LOGO_MAX_BYTES) return setWrongFile(true)
    void save(async () => ({ from: 'upload', asset_id: (await uploadPath(path)).id }), { picked: true })
  }
  const choose = async () => upload(await renderer?.promptForPaths?.({ files: true, multiple: false, prompt: 'Choose' }))

  // An uploaded logo, or one whose file is gone, has a place of its own.
  const own = set && current && found && !found.some((logo) => logo.asset_id === asset)
  const logos = [
    ...(own ? [{ key: 'logo-current', label: PROJECT_LOGO_COPY.current, source: current, selected: !pressed, run: () => {} }] : []),
    ...(found ?? []).map((logo, i) => ({
      key: `logo-found-${i}`,
      label: PROJECT_LOGO_COPY.found(logo.path),
      source: `data:image/png;base64,${(dark && logo.dark_image) || logo.image}`,
      selected: pressed ? pressed === logo.asset_id : logo.asset_id === asset,
      run: () => { if (busy) return; setPressed(logo.asset_id); void save(async () => foundSource(logo), { stay: true }) },
    })),
  ]
  const rows = [
    { key: 'logo-upload', icon: N.imageUpload, label: PROJECT_LOGO_COPY.upload, run: () => void choose() },
    ...(set ? [{ key: 'logo-remove', icon: N.trash, label: PROJECT_LOGO_COPY.remove, run: () => void save(async () => null) }] : []),
  ]

  const onKeyDown = (e: { key?: string }) => {
    if (e.key === 'escape') return close()
    const keys = [...logos, ...rows]
    const now = keys.findIndex((entry) => entry.key === active)
    if (e.key === 'enter' || e.key === 'space') return keys[now]?.run()
    const inLogos = now >= 0 && now < logos.length
    const step = e.key === 'right' && inLogos ? 1 : e.key === 'left' && inLogos ? -1 : e.key === 'down' ? (inLogos ? PER_ROW : 1) : e.key === 'up' ? (inLogos ? -PER_ROW : -1) : 0
    if (!step) return
    // Down from any logo of the last line reaches Upload.
    const next = now < 0 ? (step > 0 ? 0 : keys.length - 1) : inLogos && step === PER_ROW ? (now + step < logos.length ? now + step : logos.length) : now + step
    if (keys[next]) setActive(keys[next]!.key)
  }

  if (!found && !slow) return null
  return (
    <PopupLayer
      ref={panel}
      position={at}
      priority={2}
      testId="logo-popover"
      role="dialog"
      aria-label={PROJECT_LOGO_COPY.title(name)}
      tabIndex={0}
      autoFocus
      leaving={leaving}
      onLeft={close}
      onKeyDown={onKeyDown}
      onMouseDownOutside={() => setLeaving(true)}
      onMouseLeave={() => setActive(null)}
      onFileDragChange={(e) => setOver(!!e.hovered)}
      onFileDrop={(e) => { setOver(false); upload(e.paths) }}
      style={{ ...popoverStyle(t), display: 'flex', flexDirection: 'column', width: WIDTH, padding: MENU.pad }}
    >
      {(!found || logos.length > 0) && <>
        <div testId="logo-choices" style={{ display: 'flex', flexWrap: 'wrap', gap: GAP, padding: INSET }}>
          {found
            ? logos.map(({ key, label, source, selected, run }) => (
              <div
                key={key}
                testId={key}
                role="button"
                aria-label={label}
                aria-pressed={selected}
                onMouseMove={() => { if (active !== key) setActive(key) }}
                onMouseDown={() => {}}
                onClick={run}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: CELL, height: CELL, flexShrink: 0, borderRadius: MENU.rowRadius, ...menuFill(t, { active: active === key, selected }) }}
              >
                <img src={source} alt="" objectFit="contain" style={{ width: PICTURE, height: PICTURE, pointerEvents: 'none' }} />
              </div>
            ))
            : Array.from({ length: PER_ROW }, (_, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: CELL, height: CELL, flexShrink: 0 }}><Skeleton width={PICTURE} height={PICTURE} radius={7} /></div>
            ))}
        </div>
        <MenuLine />
      </>}
      {rows.map(({ key, icon, label, run }) => (
        <div
          key={key}
          testId={key}
          role="button"
          onMouseMove={() => { if (active !== key) setActive(key) }}
          onMouseDown={() => {}}
          onClick={run}
          style={menuRow(t, { active: active === key || (over && key === 'logo-upload') })}
        >
          <MenuLit value={active === key}><MenuIcon source={icon} /><MenuText>{label}</MenuText></MenuLit>
        </div>
      ))}
      {wrongFile && <div style={{ paddingLeft: MENU.px, paddingRight: MENU.px, paddingTop: 4, paddingBottom: 6 }}><ErrorText testId="logo-wrong-file">{PROJECT_LOGO_COPY.wrongFile}</ErrorText></div>}
    </PopupLayer>
  )
}
