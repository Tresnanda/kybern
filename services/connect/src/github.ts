import type { Env } from './env.ts'
import type { Account } from './wire.ts'

const site = (env: Env) => (env.GITHUB_BASE_URL ?? 'https://github.com').replace(/\/$/, '')
export const githubOrigin = (env: Env) => new URL(site(env)).origin

export function authorizeUrl(env: Env, redirect: string, state: string, challenge: string): string {
  const url = new URL(`${site(env)}/login/oauth/authorize`)
  url.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID ?? '', redirect_uri: redirect, state, code_challenge: challenge, code_challenge_method: 'S256',
  }).toString()
  return url.href
}

/** Who signed in, or nothing when GitHub didn't say. The token lives only inside this function. */
export async function whoIs(env: Env, redirect: string, code: string, verifier: string): Promise<Account | undefined> {
  try {
    const signal = AbortSignal.timeout(10_000)
    const granted = await fetch(`${site(env)}/login/oauth/access_token`, {
      method: 'POST', redirect: 'manual', signal,
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'Kybern-Connect' },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: redirect, code_verifier: verifier,
      }),
    })
    const { access_token: token } = await granted.json<{ access_token?: unknown }>()
    if (typeof token !== 'string') return undefined
    const answered = await fetch(env.GITHUB_BASE_URL ? `${site(env)}/user` : 'https://api.github.com/user', {
      redirect: 'manual', signal,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'Kybern-Connect' },
    })
    if (!answered.ok) return undefined
    const { id, login } = await answered.json<{ id?: unknown; login?: unknown }>()
    if (!Number.isSafeInteger(id) || (id as number) < 1 || typeof login !== 'string' || !/^[\w-]{1,80}$/.test(login)) return undefined
    return { id: String(id), login }
  } catch {
    return undefined
  }
}
