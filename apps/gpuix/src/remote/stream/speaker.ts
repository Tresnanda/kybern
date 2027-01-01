// Sound where the web view has none (Linux): 48 kHz stereo samples go to the sound server's own player.
import type { Subprocess } from 'bun'

const PLAYERS: string[][] = [
  ['pw-play', '--raw', '--rate=48000', '--channels=2', '--format=s16', '--latency=40ms', '-'],
  ['pacat', '--playback', '--rate=48000', '--channels=2', '--format=s16le', '--latency-msec=40'],
  ['aplay', '-q', '-t', 'raw', '-r', '48000', '-c', '2', '-f', 'S16_LE', '-B', '60000', '-'],
]
/** A fifth of a second, 16 bits twice. What a player can't take in time is dropped: sound that is late is worse than none. */
const MOST = 48_000 * 4 * 0.2

export interface Speaker { play(samples: Buffer): void; stop(): void }

export function startSpeaker(): Speaker {
  let player: Subprocess<'pipe', 'ignore', 'ignore'> | null = null, waiting = 0, silent = false
  function start() {
    const command = PLAYERS.find(([name]) => Bun.which(name!))
    if (!command) { silent = true; return null }
    const next = Bun.spawn(command, { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' })
    void next.exited.then(() => { if (player === next) { player = null; waiting = 0 } })
    return next
  }
  return {
    play(samples) {
      if (silent || waiting > MOST) return
      player ??= start()
      if (!player) return
      waiting += samples.length
      void player.stdin.write(samples)
      void Promise.resolve(player.stdin.flush()).catch(() => {}).then(() => { waiting = Math.max(0, waiting - samples.length) })
    },
    stop() { const old = player; player = null; waiting = 0; old?.kill() },
  }
}
