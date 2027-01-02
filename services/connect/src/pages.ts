import { limits, type Env } from './env.ts'
import type { SignIn } from './crypto.ts'
import type { Code, Kind } from './wire.ts'

const escape = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

// System type, one button, and a picture that does the explaining: the computer being added, with the code on its screen.
// Everything is drawn in CSS and inline SVG, because the page may load nothing. No `style` attributes: the CSP refuses them.
const style = `
:root{color-scheme:light dark;--paper:#fff;--ink:#1d1d1f;--soft:#6e6e73;--window:#fff;--window-ink:#1d1d1f;--line:rgb(0 0 0/.1);
--metal:linear-gradient(#e9e9ec,#c9c9ce 60%,#a9a9b0);--notch:#b4b4ba;--ground:rgb(0 0 0/.16);--good:#248a3d;--sky:#fbfbfd;--mist:#bcd2ff;--sea:#3f7dff;--deep:#101814}
@media (prefers-color-scheme:dark){:root{--paper:#101011;--ink:#f5f5f7;--soft:#a1a1a6;--window:#1c1c1e;--window-ink:#f5f5f7;--line:rgb(255 255 255/.14);
--metal:linear-gradient(#77777c,#4c4c51 60%,#333337);--notch:#2c2c2f;--ground:rgb(0 0 0/.6);--good:#30d158;--sky:#0c1222;--mist:#24479c;--sea:#3f7dff;--deep:#070b0a}}
@media (prefers-contrast:more){:root{--soft:var(--ink);--line:var(--ink)}}
*{box-sizing:border-box;margin:0}
html{-webkit-text-size-adjust:100%;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
body{min-height:100svh;display:flex;flex-direction:column;align-items:center;background:var(--paper);color:var(--ink);font:1.0625rem/1.47 system-ui,sans-serif;text-align:center;
padding:max(28px,env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(24px,env(safe-area-inset-left))}
.mark{flex:none;width:36px;height:auto;fill:currentColor}
main{flex:1;width:100%;max-width:400px;display:flex;flex-direction:column}
.say{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding-block:32px}
h1{max-width:100%;font-size:1.75rem;line-height:1.18;letter-spacing:-.018em;font-weight:600;text-wrap:balance;overflow-wrap:anywhere}
p{margin-top:10px;color:var(--soft);text-wrap:pretty}
.go{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:52px;padding:12px 24px 12px 22px;border:1px solid transparent;border-radius:26px;background:var(--ink);color:var(--paper);
font:600 1.0625rem/1.3 system-ui,sans-serif;text-decoration:none;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent;transition:scale 150ms ease-out,opacity 150ms ease-out}
.go svg{flex:none;width:20px;height:20px;fill:currentColor}
.go:active{scale:.96}
.go:focus-visible{outline:3px solid #0071e3;outline-offset:3px}
@media (hover:hover){.go:hover{opacity:.88}}

.thing{position:relative;flex:none;margin-bottom:44px}
.thing::after{content:"";position:absolute;z-index:-1;inset:auto 4% -14px;height:22px;border-radius:50%;background:var(--ground);filter:blur(14px)}
.screen{display:grid;place-items:center;background:#0b0b0c;box-shadow:inset 0 0 0 1px rgb(255 255 255/.16)}
.wall{position:relative;isolation:isolate;overflow:hidden;display:grid;place-items:center;width:100%;height:100%;background:var(--sky)}
.wave,.grain{position:absolute;z-index:-1;display:block}
.wave{left:-40px;bottom:-30px;width:960px;height:calc(100% + 30px);filter:blur(13px)}
.mist{fill:var(--mist)}.sea{fill:var(--sea)}.deep{fill:var(--deep)}
.grain{inset:0;width:100%;height:100%;mix-blend-mode:overlay;opacity:.42}
.off .grain{opacity:.2}
.off{--sky:#ececef;--mist:#dcdce0;--sea:#c3c3c9;--deep:#a2a2a9}
@media (prefers-color-scheme:dark){.off{--sky:#242427;--mist:#333337;--sea:#414146;--deep:#19191b}}
.computer{width:min(320px,calc(100vw - 88px))}
.computer .screen{aspect-ratio:16/10.2;padding:8px;border-radius:16px 16px 3px 3px}
.computer .wall{border-radius:8px 8px 2px 2px}
.base{position:relative;height:11px;margin-inline:-20px;border-radius:2px 2px 11px 11px;background:var(--metal)}
.base::before{content:"";position:absolute;inset:0 auto auto 50%;translate:-50%;width:56px;height:5px;border-radius:0 0 5px 5px;background:var(--notch)}
.device .screen{width:166px;height:296px;padding:6px;border-radius:34px}
.device .wall{border-radius:28px}
.window{display:grid;place-items:center;min-width:64px;min-height:64px;padding:16px 20px;border-radius:16px;background:var(--window);color:var(--window-ink);box-shadow:0 0 0 1px var(--line),0 12px 32px -8px rgb(0 0 0/.35)}
.code{font-size:clamp(1rem,5.8vw,1.625rem);line-height:1.1;font-weight:600;letter-spacing:.035em;white-space:nowrap}
.device .code{font-size:1rem;letter-spacing:.01em}
.device .window{padding:14px 13px}
.window svg{width:34px;height:34px;fill:none;stroke:currentColor;stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round}
.window .good{color:var(--good)}

.window .kybern{width:40px;height:25px;fill:currentColor;stroke:none}
.quiet{display:inline-block;margin-top:8px;padding:12px;color:var(--soft);font-size:.9375rem}
.quiet:focus-visible,.text a:focus-visible{outline:3px solid #0071e3;outline-offset:2px;border-radius:4px}
.text{display:block;max-width:600px;padding-block:48px 24px;text-align:start}
.text h1{font-size:2rem}
.text h2{margin-top:36px;font-size:1.1875rem;line-height:1.3;font-weight:600;text-wrap:balance}
.text ul{margin-top:10px;padding-inline-start:1.2em;color:var(--soft)}
.text li+li{margin-top:6px}
.text a{color:inherit}

@media (min-width:600px) and (min-height:620px){main:not(.text){justify-content:center;padding-bottom:36px}.say{flex:none;padding-block:0 32px}.go{width:fit-content;min-width:280px;margin-inline:auto}}
@media (max-height:680px){.device .screen{width:132px;height:212px;padding:5px;border-radius:28px}.device .window{min-height:52px;padding:10px 9px;border-radius:13px}.device .code{font-size:.875rem}.thing{margin-bottom:32px}}
@media (max-height:560px){.computer{width:220px}.computer .code{font-size:1.25rem}}
@media (prefers-reduced-motion:no-preference){
.thing:not(.off) .wave{animation:drift 38s linear infinite}.thing:not(.off) .sea{animation-duration:26s}.thing:not(.off) .deep{animation-duration:32s;animation-direction:reverse}
.thing,.words,.act{animation:rise 300ms ease-out both}.words{animation-delay:100ms}.act{animation-delay:200ms}
.good path{stroke-dasharray:24;animation:draw 350ms 350ms ease-out both}
}
@media (prefers-reduced-motion:reduce){.go{transition:opacity 150ms ease-out}.go:active{scale:none;opacity:.8}}
@keyframes drift{to{translate:-320px}}
@keyframes rise{from{opacity:0;translate:0 12px;filter:blur(4px)}}
@keyframes draw{from{stroke-dashoffset:24}to{stroke-dashoffset:0}}
`

const SHAPE = '<path transform="scale(.99942 1.11595)" d="M423.92.59c105.84 15.68 112.56 281.68-12.32 281.68-62.72 0-101.92-73.36-136.64-92.4-10.08-5.04-21.28-7.28-33.04-4.48-34.16 7.84-63.28 67.76-118.16 90.16-8.96 3.36-20.16 6.72-33.04 6.16C35.84 282.83 0 215.63 0 140.59 0 65.55 36.4-1.65 90.72.03c60.48.56 91.84 53.76 127.12 81.76 13.44 10.64 23.52 15.68 37.52 15.12 40.88-1.68 62.16-52.08 112.56-82.88 13.44-7.84 33.04-15.12 56-13.44z"/>'
const MARK = `<svg class="mark" viewBox="0 0 504 315" role="img" aria-label="Kybern">${SHAPE}</svg>`
const KYBERN = `<svg class="kybern" viewBox="0 0 504 315" aria-hidden="true">${SHAPE}</svg>`
const GITHUB = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>'
const CHECK = '<svg class="good" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.7 4.7L19 7.5"/></svg>'
const CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/></svg>'
const PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7v10M15 7v10"/></svg>'
const CROSS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>'
const DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v13M6.5 12.5 12 18l5.5-5.5"/></svg>'
const ALERT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v7M12 17.5v.01"/></svg>'

/** One wave, 320 wide and repeated, so that drifting by 320 has no seam. `top` and `low` are its crest and trough in percent. */
const wave = (name: string, low: number, top: number) => {
  const line = [0, 320, 640].map(x => `C${x + 60} ${low} ${x + 100} ${top} ${x + 160} ${top}S${x + 260} ${low} ${x + 320} ${low}`).join('')
  return `<svg class="wave ${name}" viewBox="0 0 960 100" preserveAspectRatio="none" aria-hidden="true"><path d="M0 ${low}${line}V120H0Z"/></svg>`
}
const WAVES = wave('mist', 52, 26) + wave('sea', 66, 40) + wave('deep', 90, 68)
  + '<svg class="grain" aria-hidden="true"><filter id="grain"><feTurbulence type="fractalNoise" baseFrequency="1.37" numOctaves="3"/><feColorMatrix values="2.6 0 0 0 -.8 2.6 0 0 0 -.8 2.6 0 0 0 -.8 0 0 0 0 1"/></filter><rect width="100%" height="100%" filter="url(#grain)"/></svg>'

/** The computer or phone this is about, with `inside` in a window on its screen. Grey when nothing will come of it. */
const drawn = (kind: Kind | undefined, inside: string, off = false) => {
  const what = kind === 'device' ? 'device' : 'computer'
  return `<div class="thing ${what}${off ? ' off' : ''}"><div class="screen"><div class="wall">${WAVES}<div class="window">${inside}</div></div></div>${what === 'computer' ? '<div class="base"></div>' : ''}</div>`
}

let styleHash: Promise<string> | undefined
const hashed = () => styleHash ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(style))
  .then(digest => btoa(String.fromCharCode(...new Uint8Array(digest))))

type Page = { /** `%` stands for `name`. */ title: string; name?: string; picture: string; next?: string; action?: string; status?: number; /** Where the button's form may lead, also by way of GitHub. */ leads?: string[] }

const page = ({ title, name = '', picture, next, action, status, leads }: Page) => html(escape(title.replace('%', () => name)), `<main>
<div class="say">${picture}<div class="words"><h1>${escape(title).replace('%', () => `<bdi>${escape(name)}</bdi>`)}</h1>${next ? `<p>${escape(next)}</p>` : ''}</div></div>
${action ? `<div class="act">${action}</div>` : ''}
</main>`, status, leads)

async function html(title: string, main: string, status = 200, leads?: string[]): Promise<Response> {
  const body = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#fff" media="(prefers-color-scheme:light)">
<meta name="theme-color" content="#101011" media="(prefers-color-scheme:dark)">
<title>${title}</title>
<style>${style}</style>
${MARK}
${main}
</html>
`
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; style-src 'sha256-${await hashed()}'; form-action ${leads ? `'self' ${leads.join(' ')}` : "'none'"}; frame-ancestors 'none'; base-uri 'none'`,
      // The browser leaves the page's own origin out of the button's request with "no-referrer", and that is checked.
      'referrer-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
      'x-robots-tag': 'noindex',
    },
  })
}

const thing = (kind: Kind | undefined) => kind === 'device' ? 'phone' : 'computer'

export const confirmPage = (id: string, { kind, name, way }: Pick<SignIn, 'kind' | 'name' | 'way'>, code: string, leads: string[]) => page({
  title: 'Add %?', name,
  // Only a terminal shows a code. An app gets the browser back, so there is nothing to compare.
  ...way === 'link'
    ? { picture: drawn(kind, `<span class="code">${escape(code)}</span>`), next: 'Continue only if you started this yourself just now, and the computer shows this code.' }
    : { picture: drawn(kind, KYBERN) },
  action: `<form method="post" action="/login/${escape(id)}"><button class="go">${GITHUB}Continue with GitHub</button></form><a class="quiet" href="/privacy">Privacy</a>`, leads,
})

const CLOSE = 'You can close this page.'
/** A computer's own app finished the sign-in and sends the browser here. */
export const donePage = () => page({ title: 'Your computer is connected', picture: drawn('machine', CHECK), next: CLOSE })
/** By link: whoever started it has to say that this is them. */
export const answerPage = (name: string) => page({ title: 'Now go back to %', name, picture: drawn('machine', CHECK), next: 'It asks if this is you. Nothing is added before you answer.' })
/** The end of a phone's sign-in, for a browser that didn't open the app by itself. Only the app there can use the code. */
export const backPage = (address: string, android: boolean) => android
  ? page({
    title: 'Go back to Kybern', picture: drawn('device', CHECK), next: 'It finishes the sign-in.',
    action: `<a class="go" href="${escape(`${address.replace(/^https?/, 'intent')}#Intent;scheme=${address.split(':')[0]};package=dev.kybern.mobile;end`)}">Open Kybern</a>`,
  })
  : page({ title: 'Finish on your phone', picture: drawn('device', ALERT, true), next: 'Open the link on the phone that started this. Nothing was added.' })
export const finishedPage = (kind?: Kind) => page({ title: 'This sign-in is finished', picture: drawn(kind, CHECK), next: CLOSE, status: 409 })

// The Dev app, until the Stable one has Connect (0.4.0). RELEASING.md, "The phone app".
const APP = 'https://github.com/Tresnanda/kybern/releases/download/mobile-android-dev/kybern.apk'
/** Where the code in a machine's QR leads without the app. What is behind `#` in the address stays in the browser, unread. */
export const appPage = (apple: boolean) => apple
  ? page({ title: 'Kybern isn’t on iPhone yet', picture: drawn('device', PAUSE, true), next: 'Use Kybern on an Android phone or another computer.' })
  : page({ title: 'Get Kybern for Android', picture: drawn('device', DOWN), next: 'Install it, then scan the code again.', action: `<a class="go" href="${APP}">Download</a>` })

const again = (id: string) => `<a class="go" href="/login/${escape(id)}">Try again</a>`
export const cancelledPage = (id: string) => page({ title: 'Sign-in was cancelled', picture: drawn(undefined, CROSS, true), action: again(id) })
export const githubPage = (id: string) => page({ title: 'GitHub didn’t answer', picture: drawn(undefined, ALERT, true), action: again(id), status: 502 })

export function problemPage(code: Code, env: Env, kind?: Kind): Promise<Response> {
  const { machines, devices } = limits(env)
  const say = (title: string, next: string, status: number, sign = ALERT) => page({ title, picture: drawn(kind, sign, true), next, status })
  switch (code) {
    case 'expired': return say('This sign-in has expired', 'Start again in Kybern.', 410, CLOCK)
    case 'used': return finishedPage(kind)
    case 'too_many_machines': return say(`You already have ${machines} computers`, 'Remove one in Kybern, then sign in again.', 409)
    case 'too_many_devices': return say(`You already have ${devices} devices`, 'Remove one in Kybern, then sign in again.', 409)
    case 'id_taken': return say(`This ${thing(kind)} was added before with another key`, 'Remove it in Kybern, then sign in again.', 409)
    case 'sign_up_off': return say('New accounts are paused', 'Try again later.', 403, PAUSE)
    case 'refused': return say('This computer wasn’t allowed', 'Nothing was added.', 403, CROSS)
    case 'rate_limited': return say('Too many tries', 'Wait a minute, then try again.', 429, CLOCK)
    case 'not_found': return say('This page doesn’t exist', 'Start again in Kybern.', 404)
    case 'bad_request': return say('This sign-in didn’t start here', 'Open the link from Kybern again.', 400)
    default: return say('Sign-in isn’t available', 'Try again later.', 503)
  }
}

const points = (...items: string[]) => `<ul>${items.map(item => `<li>${item}</li>`).join('')}</ul>`
/** Says what `account.ts`, `login.ts` and `room.ts` keep and see. Change it with them. */
export const privacyPage = () => html('Privacy of Kybern Connect', `<main class="text">
<h1>Privacy</h1>
<p>Kybern Connect carries messages between your devices and your computers. They are encrypted on one and decrypted on the other, so the service can’t read them.</p>
<h2>What it can’t read</h2>
<p>Your threads, files, terminals, and the private keys of your devices.</p>
<h2>What it stores</h2>
${points(
    'Your GitHub user number and name. It asks GitHub for no access to your account.',
    'For each computer and device: its name, system, public keys, when it was added and when it was last active.',
    'Which computers are connected, and how many messages and connections you used today.',
    'For up to 20 minutes: open sign-ins and codes.',
  )}
<h2>What it sees but doesn’t store</h2>
${points(
    'Your IP address.',
    'Which device talks to which computer, when, and how much.',
  )}
<p>The service keeps no logs, shows no ads, and shares nothing with anyone else. It runs on Cloudflare, which handles the traffic under <a href="https://www.cloudflare.com/privacypolicy/">its own policy</a>.</p>
<h2>Deleting it</h2>
<p>Choose Delete account in Kybern’s Settings. Everything above is deleted at once, except how much you used today, which goes at the end of the day. Cloudflare can keep a backup for up to 30 days.</p>
<h2>Questions</h2>
<p>The service is <a href="https://github.com/Tresnanda/kybern/tree/main/services/connect">open source</a>. Ask anything in <a href="https://github.com/Tresnanda/kybern/issues">Kybern’s issues</a>.</p>
</main>`)
