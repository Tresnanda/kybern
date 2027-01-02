// The phone app without its screens: `apps/mobile/src/state/runtime.ts` itself, which decides what a phone asks a
// computer for. Its native modules are the stand-ins its own tests use, and the cryptography is Node's, so that nothing
// of the app has to be installed here. There is one per process, as on a phone.
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { nativeModuleSource, seedSecure } from '../../../apps/mobile/tests/native-mocks.mjs'

const appState = `const heard = new Set()
  export const Platform = { OS: "android" }
  export const AppState = { addEventListener: (_, fn) => void heard.add(fn) }
  globalThis.__appState = state => heard.forEach(fn => fn(state))`
const stand = { 'react-native': appState, 'expo-crypto': 'export { randomUUID, randomFillSync as getRandomValues } from "node:crypto"' }
const nodeCrypto = new URL('../../../packages/kybern-client/tests/connect-crypto.mjs', import.meta.url).href
const ours = {
  'machines/connectCrypto': `import { nodeCrypto } from ${JSON.stringify(nodeCrypto)}; export const nobleConnectCrypto = () => nodeCrypto`,
  'machines/proof': `import { nodeCrypto } from ${JSON.stringify(nodeCrypto)}
    export const verifyMachineProof = ({ signingKey, proof, message }) => nodeCrypto.verify(Buffer.from(proof, "base64"), message, Buffer.from(signingKey, "base64"))`,
}
const module = source => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` })

registerHooks({
  resolve(specifier, context, next) {
    const source = stand[specifier] ?? nativeModuleSource(specifier)
    if (source) return module(source)
    const url = specifier.startsWith('.') && context.parentURL?.startsWith('file:') ? new URL(specifier, context.parentURL) : undefined
    const mine = url && Object.keys(ours).find(name => url.pathname.endsWith(`/apps/mobile/src/${name}`))
    if (mine) return module(ours[mine])
    if (url && !/\.[a-z]+$/i.test(url.pathname) && existsSync(`${fileURLToPath(url)}.ts`)) return { shortCircuit: true, url: `${url.href}.ts` }
    return next(specifier, context)
  },
})

globalThis.__secure ??= new Map()
seedSecure({})
/** What the screens do: `useSyncExternalStore` listens while a screen is open. Outside of one it only reads. */
let opening
globalThis.reconnectSubscribe = (subscribe, read) => {
  if (opening) opening.offs.push(subscribe(opening.changed))
  return read()
}
export const runtime = await import('../../../apps/mobile/src/state/runtime.ts')

/** A thread's screen: what the app runs while it is shown. */
export function openThread(id) {
  const looks = new Set()
  const screen = opening = { offs: [], changed: () => looks.forEach(look => look()) }
  runtime.useThread(id)
  opening = undefined
  // The screen's own effect, which the stand-in for React doesn't run.
  void runtime.ensureThread(id).catch(() => {})
  return {
    leave: () => screen.offs.splice(0).forEach(off => off()),
    /** What the agent said, as the screen has it now. */
    text: () => runtime.useThread(id).blocks.filter(block => block.kind === 'assistant').map(block => block.text).join(''),
    onChange: look => {
      looks.add(look)
      return () => looks.delete(look)
    },
  }
}
export const toBackground = () => globalThis.__appState('background')
export const toFront = () => globalThis.__appState('active')
