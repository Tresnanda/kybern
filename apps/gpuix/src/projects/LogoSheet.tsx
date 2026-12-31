// A project's logo: the ones in its own files as tiles, and Upload. One press sets it and closes the sheet.
// Upload stands first, so nothing under the pointer moves when the search answers.
import { useGpuix } from '@gpuix/react'
import { useEffect, useState, type ReactNode } from 'react'
import { problemOf } from '../../../../packages/kybern-client/src/problem.ts'
import { foundSource, PROJECT_LOGO_COPY, PROJECT_LOGO_MAX_BYTES, PROJECT_LOGO_TYPES } from '../../../../packages/kybern-client/src/projectLogos.ts'
import type { FoundLogo, ProjectLogoSource } from '../../../../packages/kybern-client/src/types.ts'
import { uploadPath } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { DialogBody, DialogFooter, DialogHeader, ErrorText } from '../kit/Dialog.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { useApp } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { findProjectLogos, projectLogo, setProjectLogo, useProjectLogoAsset } from './logos.ts'
import { useProjectLogo } from './ProjectIcon.tsx'

const TILE = 72
const GAP = 8
const PER_ROW = 5
const PICTURE = 36
const WIDTH = PER_ROW * TILE + (PER_ROW - 1) * GAP + 32 + 2
/** Rows of tiles that stand in while the files are searched. */
const WAITING = PER_ROW - 1

export function LogoSheet({ projectId, close }: { projectId: string; close: () => void }) {
  const [busy, setBusy] = useState(false)
  return <Dialog sheet onClose={close} width={WIDTH} testId="logo-sheet" busy={busy}><Logos projectId={projectId} close={close} busy={busy} setBusy={setBusy} /></Dialog>
}

function Logos({ projectId, close, busy, setBusy }: { projectId: string; close: () => void; busy: boolean; setBusy: (busy: boolean) => void }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const exit = useDialogClose()
  const dark = t.variant === 'dark'
  const name = useApp((s) => s.projects.find((project) => project.id === projectId)?.name ?? '')
  const set = useProjectLogoAsset(projectId, dark) !== null
  const current = useProjectLogo(projectId)
  /** `null` while the files are searched. */
  const [found, setFound] = useState<FoundLogo[] | null>(null)
  const [problem, setProblem] = useState<(Failure & { retry: () => void }) | null>(null)
  const [wrongFile, setWrongFile] = useState(false)
  const [over, setOver] = useState(false)
  const [saved, setSaved] = useState(false)
  const leave = () => (exit ? exit(close) : close())
  // Once `busy` is drawn off: the dialog refuses to go before that.
  useEffect(() => { if (saved) leave() }, [saved])

  const search = async () => {
    setFound(null); setProblem(null)
    try { setFound(await findProjectLogos(projectId)) }
    catch (error) { setFound([]); setProblem({ ...failure('look for logos in the project', error), retry: () => void search() }) }
  }
  useEffect(() => { void search() }, [projectId])

  const save = async (make: () => Promise<ProjectLogoSource | null>, picked = false) => {
    if (busy) return
    setBusy(true); setProblem(null); setWrongFile(false)
    try {
      await setProjectLogo(projectId, await make())
      setBusy(false); setSaved(true)
    } catch (error) {
      setBusy(false)
      // The picture reads as an image by its name, but not by what is in it.
      if (picked && problemOf(error)?.kind === 'invalid_input') return setWrongFile(true)
      setProblem({ ...failure('save the logo', error), retry: () => void save(make, picked) })
    }
  }
  const upload = (paths: readonly string[] | null | undefined) => {
    const path = paths?.[0]
    if (!path || busy) return
    if (!((path.split('.').pop() ?? '').toLowerCase() in PROJECT_LOGO_TYPES) || Bun.file(path).size > PROJECT_LOGO_MAX_BYTES) { setProblem(null); setWrongFile(true); return }
    void save(async () => ({ from: 'upload', asset_id: (await uploadPath(path)).id }), true)
  }
  const choose = async () => upload(await renderer?.promptForPaths?.({ files: true, multiple: false, prompt: 'Choose' }))

  const asset = projectLogo(projectId)?.asset_id
  const picture = (logo: FoundLogo) => `data:image/png;base64,${(dark && logo.dark_image) || logo.image}`
  // An uploaded logo, or one whose file is gone, has a tile of its own.
  const own = set && current && found && !found.some((logo) => logo.asset_id === asset)
  const alone = found?.length === 0 && !own
  return <>
    <DialogHeader title={PROJECT_LOGO_COPY.title(name)} onClose={close} />
    <DialogBody footer={set}>
      <div testId="logo-tiles" onFileDragChange={(e) => setOver(!!e.hovered)} onFileDrop={(e) => { setOver(false); upload(e.paths) }} style={{ display: 'flex', flexWrap: 'wrap', gap: GAP }}>
        <Tile testId="logo-upload" label={PROJECT_LOGO_COPY.upload} wide={alone} lit={over} disabled={busy} onPress={() => void choose()}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, pointerEvents: 'none' }}>
            <Icon source={N.imageUpload} size={18} color={t.textSecondary} />
            <Label color={t.textSecondary} size={12} lineHeight={16}>{PROJECT_LOGO_COPY.upload}</Label>
          </div>
        </Tile>
        {!found && Array.from({ length: WAITING }, (_, i) => <Skeleton key={i} width={TILE} height={TILE} radius={RADIUS.field} />)}
        {own && <Tile testId="logo-current" label={PROJECT_LOGO_COPY.current} selected disabled={busy} onPress={leave}><Picture source={current} /></Tile>}
        {found?.map((logo, i) => (
          <Tile key={logo.path} testId={`logo-found-${i}`} label={PROJECT_LOGO_COPY.found(logo.path)} selected={logo.asset_id === asset} disabled={busy} onPress={() => void save(async () => foundSource(logo))}>
            <Picture source={picture(logo)} />
          </Tile>
        ))}
      </div>
      {wrongFile && <ErrorText testId="logo-wrong-file">{PROJECT_LOGO_COPY.wrongFile}</ErrorText>}
      {problem && <ProblemLine error={problem.error} action={problem.action} retry={problem.retry} projectId={projectId} testId="logo-problem" />}
    </DialogBody>
    {set && <DialogFooter><Button size="lg" testId="logo-remove" disabled={busy} onClick={() => void save(async () => null)}>{PROJECT_LOGO_COPY.remove}</Button></DialogFooter>}
  </>
}

const Picture = ({ source }: { source: string }) => <img src={source} alt="" objectFit="contain" style={{ width: PICTURE, height: PICTURE, pointerEvents: 'none' }} />

function Tile({ testId, label, children, selected = false, wide = false, lit = false, disabled, onPress }: { testId: string; label: string; children: ReactNode; selected?: boolean; wide?: boolean; lit?: boolean; disabled: boolean; onPress: () => void }) {
  const t = useTheme()
  const c = useControls()
  const press = () => { if (!disabled) onPress() }
  const fill = (amount: number) => ink(t, t.variant === 'dark' ? amount * 1.4 : amount)
  return (
    <div
      testId={testId}
      role="button"
      aria-label={label}
      aria-pressed={selected}
      tabIndex={disabled ? -1 : 0}
      onClick={press}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') press() }}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', height: TILE, ...(wide ? { width: '100%' } : { width: TILE, flexShrink: 0 }), borderRadius: RADIUS.field, cursor: disabled ? 'default' : 'pointer',
        backgroundColor: fill(selected || lit ? 0.1 : 0.035),
        ...(selected || lit ? {} : { hover: { backgroundColor: fill(0.07) } }),
        focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 },
      }}
    >
      {children}
    </div>
  )
}
