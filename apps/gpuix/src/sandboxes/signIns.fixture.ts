// Whose sign-in an agent uses, for `sandboxes.fixture.tsx`: what a made-up person has at each service, answered the way the
// daemon does. Boat can say what it has and gives all or nothing; instabox can't say.
//
// `SANDBOX_AT` is where they signed in at the service: `boat`, `instabox` (only that one is connected, and it says nothing) or
// `both` (Boat has Claude Code and Codex, instabox says nothing, Kybern has some too). `two`: only instabox is connected, and a
// sandbox there showed that it has Claude Code, which Kybern has too. `SANDBOX_GITHUB=off` turns the login off.
import type { ProviderKind, SandboxServiceInfo, SandboxSignIn } from '../../../../packages/kybern-client/src/types.ts'

export const AT = process.env.SANDBOX_AT
const HAS: Record<string, readonly ProviderKind[] | null> = { boat: AT === 'boat' || AT === 'both' ? ['claude-code', 'codex'] : [], instabox: AT === 'two' ? ['claude-code'] : AT ? null : [] }

export function connectThere(services: SandboxServiceInfo[]) {
  for (const service of services) {
    if (service.id === 'boat') service.sign_ins_bring_others = true
    if (AT) Object.assign(service, { connected: AT === 'both' || (AT === 'two' ? 'instabox' : AT) === service.id, account: { label: service.id === 'boat' ? 'sam@acme.example' : 'Acme workspace' } })
  }
}

/** `signIn` with what a new sandbox at every connected service would use. */
export function withServices(signIn: SandboxSignIn, services: readonly SandboxServiceInfo[], githubOff: boolean): SandboxSignIn {
  const prefer = signIn.prefer ?? 'automatic'
  const at = services.filter((service) => service.connected).map((service) => {
    const has = HAS[service.id]?.includes(signIn.agent)
    const theirs = prefer === 'automatic' && has && !(service.sign_ins_bring_others && githubOff)
    return { service: service.id, through: theirs ? 'service' as const : signIn.status === 'signed_in' ? 'kybern' as const : 'nobody' as const, ...(has === undefined ? {} : { service_has: has }) }
  })
  const model = (id: string, display_name: string) => ({ id, display_name, efforts: ['low', 'medium', 'high'], default_effort: 'medium' })
  const opus = model('claude-opus-5-6', 'Claude Opus 5.6'), sonnet = model('claude-sonnet-5-5', 'Claude Sonnet 5.5'), haiku = model('claude-haiku-5-5', 'Claude Haiku 5.5')
  const lists = AT === 'two' && signIn.agent === 'claude-code' ? { models_by: [{ models: [sonnet, haiku], default_model: sonnet.id }, { service: 'instabox', models: [opus, sonnet, haiku], default_model: opus.id }] } : {}
  return { ...signIn, prefer, services: at, ...lists }
}

/** The thread whose agent was refused with the sign-in at Boat, while Kybern has one. `SANDBOX_ENDED=cursor`: Grok Build had no
 *  sign-in for sandboxes at all, and the fix is the sign-in itself. */
export const ENDED = 'ended'
export const endedTurn = process.env.SANDBOX_ENDED === 'cursor' ? {
  stop_reason: 'error', error: 'CURSOR_API_KEY is not set',
  problem: { kind: 'signed_out', subject: 'sandbox_agent_signed_out', title: 'Grok Build is signed out in sandboxes', hint: 'Add a key for Grok Build, then send your message again.', detail: 'CURSOR_API_KEY is not set', action: { id: 'sandbox_sign_in', label: 'Sign in', params: { agent: 'cursor' } } },
} : {
  stop_reason: 'error', error: 'API Error: 401 authentication_error',
  problem: {
    kind: 'signed_out', subject: 'sandbox_agent_signed_out', title: 'Claude Code\'s sign-in at Boat has ended', hint: 'Go on with Kybern\'s sign-in, or sign in again at Boat and send your message again.',
    detail: 'API Error: 401 authentication_error', action: { id: 'sandbox_sign_in', label: 'Use Kybern\'s sign-in', params: { agent: 'claude-code', service_ended: 'Boat', prefer: 'kybern' } },
  },
}
