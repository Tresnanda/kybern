import { limits, type Env } from './env.ts'
import type { Code, Kind } from './wire.ts'

const escape = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

const style = `
:root{color-scheme:light dark;--ink:#111;--paper:#fff;--soft:#5c5c5c;--fill:#f3f3f3}
@media (prefers-color-scheme:dark){:root{--ink:#f2f2f2;--paper:#111;--soft:#a6a6a6;--fill:#1f1f1f}}
*{box-sizing:border-box;margin:0}
body{min-height:100svh;display:grid;place-items:center;padding:24px;background:var(--paper);color:var(--ink);font:17px/1.45 system-ui,sans-serif}
main{width:100%;max-width:360px;text-align:center}
h1{font-size:24px;line-height:1.25;font-weight:600;text-wrap:balance;overflow-wrap:anywhere}
p{margin-top:8px;color:var(--soft);text-wrap:pretty}
dl{margin:24px 0 16px;padding:20px 16px;border-radius:16px;background:var(--fill)}
dt{overflow-wrap:anywhere}
dd{margin-top:4px;font:600 28px/1.2 ui-monospace,Menlo,Consolas,monospace;letter-spacing:.04em}
.go{display:block;width:100%;min-height:48px;margin-top:24px;padding:12px 16px;border:0;border-radius:12px;background:var(--ink);color:var(--paper);font:600 17px/24px system-ui,sans-serif;text-decoration:none;cursor:pointer}
.go:active{opacity:.8}
.go:focus-visible{outline:3px solid #3b82f6;outline-offset:3px}
`

let styleHash: Promise<string> | undefined
const hashed = () => styleHash ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(style))
  .then(digest => btoa(String.fromCharCode(...new Uint8Array(digest))))

/** `github` is where the button's form may lead. */
async function page(title: string, body: string, status = 200, github?: string): Promise<Response> {
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>${style}</style>
<main>
<h1>${escape(title)}</h1>
${body}
</main>
</html>
`
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; style-src 'sha256-${await hashed()}'; form-action ${github ? `'self' ${github}` : "'none'"}; frame-ancestors 'none'; base-uri 'none'`,
      // The browser leaves the page's own origin out of the button's request with "no-referrer", and that is checked.
      'referrer-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
      'x-robots-tag': 'noindex',
    },
  })
}

const thing = (kind: Kind | undefined) => kind === 'device' ? 'device' : 'computer'

export const confirmPage = (id: string, { kind, name, code }: { kind: Kind; name: string; code: string }, github: string) =>
  page(`Add this ${thing(kind)}?`, `<dl><dt><bdi>${escape(name)}</bdi></dt><dd>${escape(code)}</dd></dl>
<p>Continue only if it shows the same code.</p>
<form method="post" action="/login/${escape(id)}"><button class="go">Continue with GitHub</button></form>`, 200, github)

const CLOSE = '<p>You can close this page.</p>'
export const addedPage = (name: string) => page(`${name} was added`, CLOSE)
export const finishedPage = () => page('This sign-in is finished', CLOSE, 409)

const again = (id: string | undefined) => id ? `<a class="go" href="/login/${escape(id)}">Try again</a>` : ''
export const cancelledPage = (id: string) => page('Sign-in was cancelled', again(id))
export const githubPage = (id: string) => page('GitHub didn’t answer', again(id), 502)

export function problemPage(code: Code, env: Env, kind?: Kind): Promise<Response> {
  const { machines, devices } = limits(env)
  const say = (title: string, next: string, status: number) => page(title, `<p>${next}</p>`, status)
  switch (code) {
    case 'expired': return say('This sign-in has expired', 'Start again in Kybern.', 410)
    case 'used': return finishedPage()
    case 'too_many_machines': return say(`You already have ${machines} computers`, 'Remove one in Kybern, then sign in again.', 409)
    case 'too_many_devices': return say(`You already have ${devices} devices`, 'Remove one in Kybern, then sign in again.', 409)
    case 'id_taken': return say(`This ${thing(kind)} was added before with another key`, 'Remove it in Kybern, then sign in again.', 409)
    case 'sign_up_off': return say('New accounts are paused', 'Try again later.', 403)
    case 'rate_limited': return say('Too many tries', 'Wait a minute, then try again.', 429)
    case 'not_found': return say('This page doesn’t exist', 'Start again in Kybern.', 404)
    case 'bad_request': return say('This sign-in didn’t start here', 'Open the link from Kybern again.', 400)
    default: return say('Sign-in isn’t available', 'Try again later.', 503)
  }
}
