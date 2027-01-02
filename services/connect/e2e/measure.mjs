// How many messages the phone app costs, counted where Cloudflare counts them: each one that reaches a relay socket.
//   node e2e/measure.mjs [--seconds 12]
// An agent writes twenty pieces of text a second and runs a command every two.
import { parseArgs } from 'node:util'
import { World, until } from './world.mjs'

const { values } = parseArgs({ options: { seconds: { type: 'string', default: '12' } } })
const span = Number(values.seconds)
const world = await World.start()
const wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000))
const results = {}
try {
  const { openThread, runtime } = await import('./app.mjs')
  const mac = await world.daemon('studio', { agentPace: 50 })
  await mac.signIn()
  await runtime.boot()
  const signIn = await runtime.phoneConnect().signIn(world.url)
  const { back } = await world.approveInBrowser(signIn.url)
  await runtime.phoneConnect().returned(back.href)
  await until('the app to open', () => runtime.getState().status === 'open', look => runtime.subscribeApp(look))
  const count = async (name, open) => {
    await wait(2)
    const from = world.tap.messages.length
    await wait(span)
    const sent = world.tap.messages.slice(from)
    results[name] = { perMinute: Math.round(sent.length * 60 / span), bytes: sent.reduce((sum, { bytes }) => sum + bytes, 0) }
    console.log(name, JSON.stringify(results[name]))
  }
  await count('idle')
  const work = `stream ${(span + 20) * 20}`
  const one = await mac.thread(work)
  await count('working, not open')
  await mac.call('threads.interrupt', { thread_id: one })
  const two = await mac.thread(work)
  const shown = openThread(two)
  await count('working, open')
  shown.leave()
  await mac.call('threads.interrupt', { thread_id: two })
  const three = await Promise.all([1, 2, 3].map(() => mac.thread(work)))
  openThread(three[0])
  await count('three working, one open')
} catch (error) {
  console.error(error)
} finally {
  await world.stop()
}
process.exit()
