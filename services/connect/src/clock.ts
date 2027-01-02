/** Every time the service reads goes through here, so the tests can set it. Nothing in `src` changes it. */
export const clock = { now: (): number => Date.now() }

/** The UTC day, counted from 1970. */
export const today = (): number => Math.floor(clock.now() / 86_400_000)
export const iso = (ms: number): string => new Date(ms).toISOString()
