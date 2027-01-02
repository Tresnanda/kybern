import { DurableObject } from 'cloudflare:workers'
import { type Env, limits } from './env.ts'

type Day = { day: number; used: number }

/** The one object that counts the whole service's messages of a day. It hands them out before they are spent. */
export class Meter extends DurableObject<Env> {
  /** Up to `want` messages of `day`. What was handed out counts as spent until it comes back. */
  take(day: number, want: number): { day: number; got: number } {
    const at = this.read(day)
    const got = Math.max(0, Math.min(want, limits(this.env).serviceMessages - at.used))
    if (got) this.ctx.storage.kv.put<Day>('day', { day: at.day, used: at.used + got })
    return { day: at.day, got }
  }

  /** Called at most once for messages nobody used; a call that gets lost leaves them spent. */
  give(day: number, unused: number): void {
    const at = this.read(day)
    if (at.day === day) this.ctx.storage.kv.put<Day>('day', { day, used: Math.max(0, at.used - unused) })
  }

  /** The caller's clock may be ahead of this one at midnight; a day never goes back. */
  private read(day: number): Day {
    const kept = this.ctx.storage.kv.get<Day>('day')
    return kept && kept.day >= day ? kept : { day, used: 0 }
  }
}
