// The one offer of Kybern Connect is answered once, in setup or in the notice, and the answer is kept for this person in the client
// config folder (like `machines/notice.ts`). `network-intro.json`, the answer to the Tailscale introduction it replaced, is not read:
// whoever answered that one sees this one once.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { writeAllowed } from '../shell/persist.ts'
import type { OfferChoice } from './model.ts'

export const CHOICE_FILE = 'connect-offer.json'

export function offerChoice(dir: string): OfferChoice | null {
  try {
    const { choice } = JSON.parse(readFileSync(path.join(dir, CHOICE_FILE), 'utf8')) as { choice?: string }
    return choice === 'signed-in' || choice === 'later' ? choice : null
  } catch { return null }
}

export function recordOffer(dir: string, choice: OfferChoice) {
  const file = path.join(dir, CHOICE_FILE)
  if (!writeAllowed(file)) return
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ choice, at: new Date().toISOString() }), { mode: 0o600 })
    renameSync(temp, file)
  } catch { /* A config folder that can't be written only means it is offered again next time. */ }
}
