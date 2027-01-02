// The real service on this computer, with a pretend GitHub unless GITHUB_BASE_URL names one.
//   node local/serve.mjs [--port 8787] [--lab]
// Prints one line of JSON, {"url","github"}, when it is ready. Any variable of the service can be set in the environment.
import { parseArgs } from 'node:util'
import { startGithub } from './github.mjs'
import { config, start } from './workerd.mjs'

const { values } = parseArgs({ options: { port: { type: 'string', default: '8787' }, lab: { type: 'boolean', default: false } } })
const github = process.env.GITHUB_BASE_URL ? undefined : await startGithub()
const secrets = {
  GITHUB_BASE_URL: github?.url, GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret',
  TICKET_KEY: 'only-for-this-computer-never-deploy-it',
}
const set = Object.fromEntries([...Object.keys(config.vars), ...Object.keys(secrets)]
  .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]))
const service = await start({ port: Number(values.port), vars: { ...secrets, ...set }, entry: values.lab ? 'test/lab.js' : undefined })

const stop = async () => {
  await service.stop()
  await github?.stop()
  process.exit()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop)
console.log(JSON.stringify({ url: service.url, github: github?.url ?? process.env.GITHUB_BASE_URL }))
await service.exited
await github?.stop()
