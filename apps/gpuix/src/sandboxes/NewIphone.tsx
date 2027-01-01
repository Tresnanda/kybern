// "iPhone in a sandbox": a Mac at a sandbox service that runs for its iPhones alone, and only while somebody uses one. There is one
// size, and nothing of the project goes there: it only says whose costs these are and whose agents may use it.
import { useEffect, useState } from 'react'
import { SANDBOX_AHEAD_FEATURE, type SandboxSizeInfo, type Thread } from '../../../../packages/kybern-client/src/types.ts'
import { infoOf, primaryId } from '../accounts/store.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { describe } from '../problems/describe.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { problemProps } from '../problems/props.ts'
import { showPhoneOf } from '../remote/phones.ts'
import { machineOfThreadId, ownProjectId, requireThreadClient } from '../state.ts'
import { isConnected } from './model.ts'
import { Sizes } from './NewSandbox.tsx'
import { close, SheetStep } from './sheetParts.tsx'
import { showSandboxSheet, useSandboxSource, type SandboxHome, type SandboxSheet } from './store.ts'

const SYSTEM = 'iphone'

function useIphoneService(home: SandboxHome) {
  const services = useSandboxSource(home).services.filter((service) => service.systems?.some((info) => info.system === SYSTEM))
  return services.find(isConnected) ?? services[0]
}

/** Opens the sheet for the Phone panel `panel` of this thread; unset where no service has Macs. One that isn't connected is first. */
export function useAddIphone(thread: Thread, panel: string): (() => void) | undefined {
  const home = machineOfThreadId(thread.id)
  const service = useIphoneService(home)
  if (!service || !infoOf(home ?? primaryId())?.features?.includes(SANDBOX_AHEAD_FEATURE)) return undefined
  // Another machine's services are connected there.
  if (!isConnected(service) && !home) return () => showSandboxSheet({ kind: 'connect', service: service.id })
  return () => showSandboxSheet({ kind: 'new_iphone', project: ownProjectId(thread), home, panel })
}

export function NewIphone({ project, home, panel }: Extract<SandboxSheet, { kind: 'new_iphone' }>) {
  const service = useIphoneService(home)
  const id = service?.id
  const [sizes, setSizes] = useState<readonly SandboxSizeInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Failure | null>(null)
  const [asked, setAsked] = useState(0)
  useEffect(() => {
    if (!id) return
    let stale = false
    const load = async () => (await requireThreadClient(null, home).call('sandboxes.sizes', { service: id, system: SYSTEM })).sizes
    load().then((found) => { if (!stale) setSizes(found) }, (error) => { if (!stale) setProblem(failure('read the price', error)) })
    return () => { stale = true }
  }, [id, home, asked])
  const create = async () => {
    if (busy || !id || !sizes.length) return
    setBusy(true); setProblem(null)
    try {
      const made = await requireThreadClient(null, home).call('sandboxes.create', { project_id: project, service: id, system: SYSTEM })
      showPhoneOf(panel, made.box_id, home)
      close()
    } catch (error) { setProblem(failure('start an iPhone', error)); setBusy(false) }
  }
  const again = () => { setProblem(null); setAsked((n) => n + 1) }
  const shown = problem && problemProps(describe(problem.error, { action: problem.action }), {}, 'sandbox-new-problem')
  // A fix opens somewhere else, so the sheet makes way for it. Create is still there for another try at making it.
  const fix = shown?.primary ? { ...shown.primary, onClick: () => { close(); shown.primary!.onClick() } } : sizes.length ? undefined : { label: 'Try again', onClick: again }
  // Without a Mac to have there is nothing to create, only what helps.
  const offered = sizes.length > 0 || !problem
  return <SheetStep
    testId="sandbox-new" title="New iPhone sandbox" {...(offered ? { description: 'It runs only while you use it.', primary: { label: 'Create', testId: 'sandbox-new-create', busy, disabled: !sizes.length, onClick: () => void create() } } : {})}
  >
    {offered && <Sizes
      offers={service ? [{ service: service.id, name: service.name, sizes }] : []} service={sizes.length ? id : undefined} sizes={sizes} size={sizes[0]?.id} systems={[]} system={SYSTEM} disabled={busy}
      onSystem={() => {}} onService={() => {}} onSize={() => {}} onEnter={() => void create()}
    />}
    {shown && <ProblemRow {...shown} primary={fix} secondary={undefined} />}
  </SheetStep>
}
