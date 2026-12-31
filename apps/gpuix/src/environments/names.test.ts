import { expect, test } from 'bun:test'
import { machineNameFrom, sshTarget } from './Dialogs.tsx'

test('a machine is named after its address until the person names it', () => {
  expect(['ana@dev-box.local:2222', 'https://studio.tail1234.ts.net/', 'devbox', '10.0.0.4:4199', ''].map(machineNameFrom)).toEqual(['dev-box', 'studio', 'devbox', '10.0.0.4', ''])
})
test('a pasted ssh command is the machine in it', () => {
  expect(['ssh ana@dev-box', 'ssh -p 2222 ana@dev-box', 'ssh -i ~/.ssh/key ana@dev-box', 'ana@dev-box', 'ssh '].map(sshTarget)).toEqual(['ana@dev-box', 'ana@dev-box:2222', 'ana@dev-box', 'ana@dev-box', 'ssh '])
})
