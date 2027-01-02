import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const binary = createRequire(import.meta.url)('workerd').default
export const config = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''))

const quote = value => JSON.stringify(String(value))

/**
 * Starts the service on workerd, the runtime Cloudflare itself uses, with the variables of `wrangler.jsonc`. The sources
 * need no bundler: only their types are taken out. Answers with its address, its folder of stored objects, and `stop`.
 */
export async function start({ entry = 'src/worker.ts', vars = {}, port = 0, log = 'inherit' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'kybern-connect-'))
  const store = join(home, 'store')
  mkdirSync(store)
  const files = [...readdirSync(join(root, 'src')).map(name => `src/${name}`), ...entry.startsWith('src/') ? [] : [entry]]
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8')
    mkdirSync(dirname(join(home, file)), { recursive: true })
    writeFileSync(join(home, file), file.endsWith('.ts') ? stripTypeScriptTypes(text) : text)
  }
  files.sort((a, b) => Number(b === entry) - Number(a === entry))
  const objects = config.durable_objects.bindings
  const bindings = [
    // Locally sign-ups are open, whatever the live switch says.
    ...Object.entries({ ...config.vars, SIGN_UP: 'on', ...vars }).filter(([, value]) => value !== undefined)
      .map(([name, value]) => `(name = ${quote(name)}, text = ${quote(value)})`),
    ...objects.map(({ name, class_name }) => `(name = ${quote(name)}, durableObjectNamespace = ${quote(class_name)})`),
  ]
  writeFileSync(join(home, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .connect),
    (name = "store", disk = (path = ${quote(store)}, writable = true)),
    (name = "internet", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);
const connect :Workerd.Worker = (
  modules = [${files.map(file => `(name = ${quote(file)}, esModule = embed ${quote(file)})`).join(', ')}],
  compatibilityDate = ${quote(config.compatibility_date)},
  compatibilityFlags = [${entry.startsWith('src/') ? '' : '"unsafe_module"'}],
  durableObjectNamespaces = [${objects.map(({ class_name }) => `(className = ${quote(class_name)}, uniqueKey = ${quote(class_name)}, enableSql = true)`).join(', ')}],
  durableObjectStorage = (localDisk = "store"),
  bindings = [${bindings.join(', ')}],
);
`)
  // When this process is killed nobody is left to stop workerd. The shell around it sees the pipe on fd 4 close, and does.
  const child = spawn('/bin/sh', ['-c', '"$0" "$@" 4<&- & exec 3>&-; read -r _ <&4; kill -9 $!', binary,
    'serve', '--experimental', '--control-fd=3', join(home, 'config.capnp')], { stdio: ['ignore', log, log, 'pipe', 'pipe'] })
  const exited = new Promise(resolve => child.stdio[3].once('close', resolve))
  const stop = async () => {
    child.stdio[4].destroy()
    await exited
    rmSync(home, { recursive: true, force: true })
  }
  const listening = await Promise.race([
    new Promise(resolve => {
      let said = ''
      child.stdio[3].on('data', chunk => {
        said += chunk
        const line = said.split('\n').find(text => text.includes('"listen"'))
        if (line) resolve(JSON.parse(line).port)
      })
    }),
    exited.then(() => undefined),
  ])
  if (!listening) {
    await stop()
    throw new Error('workerd did not start')
  }
  return { url: `http://127.0.0.1:${listening}`, store, stop, exited }
}
