// The decision in a gateway sign-in, apart from the app's state so it can be tested: start it on the daemon that holds the server, and
// open the page here, through this computer's daemon (`mcp.signin.handoff`) when the server's daemon is on another machine.
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { MachineId } from '../../../../packages/kybern-client/src/types.ts'
import { MCP_GATEWAY_FEATURE } from './model.ts'

export interface SignInDeps {
  /** The daemon whose list holds the server. */
  theirs: KybernClient
  /** This computer's daemon, when the server's is on another machine and one runs here. */
  own: KybernClient | null
  /** The server's machine, when it isn't this computer's. */
  machineId?: MachineId
  /** The server's daemon runs on this computer, so its own loopback port gets the browser's redirect. */
  here: boolean
  open: (url: string) => Promise<unknown>
}

export type SignInStart = { signedIn: true } | { signedIn: false; url: string; caught: boolean }

const knows = (client: KybernClient | null) => !!client?.info?.features?.includes(MCP_GATEWAY_FEATURE)

/** Which account a sign-in is for: another one (Add account), one that needs signing in again, else the default. */
export interface SignInAccount { account?: string; addAccount?: boolean }

/** Start the sign-in and open its page here. `caught`: a daemon will get the redirect, so nothing needs pasting. */
export async function beginSignIn(server: string, deps: SignInDeps, which: SignInAccount = {}): Promise<SignInStart> {
  const result = await deps.theirs.call('mcp.signin', { name: server, ...(which.account ? { account: which.account } : {}), ...(which.addAccount ? { add_account: true } : {}) })
  if (result.signed_in) return { signedIn: true }
  if (!result.authorization_url) throw new Error('The server sent no sign-in page')
  let url = result.authorization_url
  let caught = deps.here && result.listening
  if (deps.machineId && result.login_id && knows(deps.own)) {
    try {
      url = (await deps.own!.call('mcp.signin.handoff', { machine_id: deps.machineId, login_id: result.login_id })).url
      caught = true
    } catch { /* this computer can't catch it (a busy port, an older daemon): the address is pasted instead */ }
  }
  await deps.open(url)
  return { signedIn: false, url, caught }
}
