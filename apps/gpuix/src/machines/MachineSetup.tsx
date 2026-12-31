import { toastProblem } from '../problems/toast.ts'
import { useEffect } from 'react'
import { Button } from '../kit/Button.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from '../settings/controls.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { ErrorText } from '../kit/Dialog.tsx'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { machineSetup, useMachineSetup } from './setupRuntime.ts'
import { setupBusy, type SetupRow, type SetupState } from './setup.ts'
import { MachineSymbol, SetupStatus } from './SetupVisuals.tsx'
import { RowTitle } from '../settings/type.tsx'

export function MachineSetupSection() {
  const state = useMachineSetup()
  useEffect(() => { void machineSetup().start() }, [])
  const retry = (row: SetupRow, install: boolean) => { void machineSetup().retry(row.target.id, install).catch(error => toastProblem(error, { action: 'set up this machine', retry: () => retry(row, install) })) }
  return <MachineSetupPanel state={state} onCheck={() => { void machineSetup().start(true) }} onRetry={row => retry(row, false)} onInstall={row => retry(row, true)} onCancel={row => machineSetup().cancel(row.target.id)} onAccess={row => showEnvironmentDialog({ kind: 'add', target: row.target.address ?? row.target.target, name: row.target.name })} />
}

/** The same native panel is rendered by the deterministic fixture; status is never inferred from a timer. */
export function MachineSetupPanel({ state, onCheck, onRetry, onInstall, onCancel, onAccess }: {
  state: SetupState
  onCheck: () => void
  onRetry: (row: SetupRow) => void
  onInstall: (row: SetupRow) => void
  onCancel: (row: SetupRow) => void
  onAccess: (row: SetupRow) => void
}) {
  const t = useTheme()
  return <Section title="Connect your other machines" accessory={<Button testId="machine-setup-check" size="sm" busy={state.discovering} disabled={state.rows.some(row => setupBusy(row.phase))} onClick={onCheck}>Check again</Button>}>
    {!state.rows.length && <Row title="" description={state.discovering ? 'Checking saved connections…' : 'No saved connections found. Add a machine below.'} />}
    {state.rows.map(row => <div key={row.target.id} testId={`machine-setup-${row.target.id}`} style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 16, paddingRight: 16, paddingTop: 11, paddingBottom: 11 }}>
      <MachineSymbol os={row.target.os} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
        <RowTitle>{row.target.name}</RowTitle>
        {row.phase !== 'ready' && <Label color={row.phase === 'error' ? t.red : t.textSecondary} size={13} lineHeight={18}>{row.target.online === false ? 'Offline on Tailscale. Turn it on first.' : row.detail}</Label>}
      </div>
      {setupBusy(row.phase) ? <>
        <Spinner size={14} color={t.textSecondary} />
        <Button testId={`machine-setup-cancel-${row.target.id}`} size="sm" onClick={() => onCancel(row)}>Cancel</Button>
      </> : row.phase === 'ready' ? <SetupStatus kind="ready" text="Connected" />
        : row.phase === 'install' ? <Button testId={`machine-setup-install-${row.target.id}`} size="sm" onClick={() => onInstall(row)}>Install and connect</Button>
          : row.phase === 'access' ? <Button testId={`machine-setup-access-${row.target.id}`} size="sm" onClick={() => onAccess(row)}>Set up access</Button>
            : ['error', 'canceled', 'off'].includes(row.phase) ? <Button testId={`machine-setup-retry-${row.target.id}`} size="sm" onClick={() => onRetry(row)}>Try again</Button> : null}
    </div>)}
    {state.error && <Row title="" description={<ErrorText>{state.error}</ErrorText>} />}
  </Section>
}
