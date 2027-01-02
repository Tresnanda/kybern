// Settings › Machines › Phones and tablets: phones and other devices that can see and drive every machine from one pairing. The pairing
// dialog and the list live in `environments/Dialogs.tsx`; this is where they open from.
import { useConnect } from '../connect/store.ts'
import { useApp } from '../state.ts'
import { Row, Section } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'

export function PairedDevices() {
  const connected = useApp((s) => s.status === 'open')
  // With Kybern Connect above, which adds phones too, this is the way that needs neither an account nor the internet.
  const connect = !!useConnect()?.allowed
  const pair = <Button testId="paired-devices-open" disabled={!connected} onClick={() => showEnvironmentDialog({ kind: 'pair' })}>Pair a device</Button>
  return <Section>
    {connect ? <Row title="Pair on your own network">{pair}</Row> : <Row title="Phones and tablets" description="They reach your other machines through this one too.">{pair}</Row>}
  </Section>
}
