import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Browser, heading, MINUTE, PORT, Service } from './service.mjs'

/** What the browser takes to the app on its own device. */
const codeIn = back => back.searchParams.get('code')
/** Changes one letter in the middle, where each one counts. */
const spoil = text => text.slice(0, 9) + (text[9] === 'A' ? 'B' : 'A') + text.slice(10)

test('a computer signs in with the code its own browser brings back', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac-mini')
  const login = await mac.startLogin()
  assert.match(login.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(Date.parse(login.expires_at), service.now + 10 * MINUTE)

  const browser = new Browser(service)
  const page = await browser.open(login.url)
  assert.equal(heading(page), 'Add mac-mini?')
  assert.ok(!page.html.includes(login.code), 'the app shows no code, so the page asks for none')
  assert.equal(service.github.asked.length, 0, 'nobody reaches GitHub before they saw the page')
  // Chrome checks every address the button ends at, also behind GitHub.
  assert.ok(page.headers.get('content-security-policy').includes(`form-action 'self' ${service.github.url} http://127.0.0.1:${PORT};`))

  const { back } = await browser.press()
  assert.equal(back.origin + back.pathname, `http://127.0.0.1:${PORT}/connect/back`)
  assert.deepEqual([...back.searchParams.keys()], ['login', 'code'])
  assert.equal(back.searchParams.get('login'), login.login_id)
  await service.lab('evict')
  assert.deepEqual(['Account', 'Login'].map(service.storedRows, service), [0, 0], "GitHub's answer alone adds nothing")

  const done = await mac.finish(login, codeIn(back))
  assert.deepEqual([done.status, done.body.account], [200, { id: '1001', login: 'mona' }])
  assert.deepEqual(done.body.directory.machines.map(({ id, name, cert, unconfirmed }) => ({ id, name, cert, unconfirmed })),
    [{ id: mac.id, name: 'mac-mini', cert: mac.join().cert, unconfirmed: undefined }])
  assert.equal(heading(await browser.open(`${service.url}/login/done`)), 'Your computer is connected')
  assert.equal(heading(await browser.open(`${service.url}/login/done?problem=too_many_machines`)), 'You already have 10 computers')
  assert.equal(heading(await browser.open(`${service.url}/login/done?problem=<b>`)), 'Sign-in isn’t available')

  const [asked] = service.github.asked
  assert.equal(asked.scope, undefined)
  const kept = service.stored()
  assert.equal(kept.includes(service.github.issued[0]), false, "GitHub's token is not stored")
  assert.ok(kept.includes(mac.id), 'the search above looks in the right place')
})

test('a phone gets its code through a page the app opens, and the page has a button for it', async t => {
  const service = await Service.start(t)
  const phone = service.device()
  const login = await phone.startLogin()
  const browser = new Browser(service)
  const { back } = await browser.approve(login.url)
  assert.equal(back.origin + back.pathname, `${service.url}/c/back`)
  const android = await browser.go('GET', back.href, { 'user-agent': 'Mozilla/5.0 (Linux; Android 16; Pixel 9)' })
  assert.equal(heading(android), 'Go back to Kybern')
  const button = android.html.match(/<a class="go" href="([^"]+)"/)[1].replaceAll('&#38;', '&')
  const [address, intent] = button.split('#')
  assert.equal(address, back.href.replace(/^http/, 'intent'))
  assert.equal(intent, 'Intent;scheme=http;package=dev.kybern.mobile;end')
  assert.doesNotMatch(android.html, /<script/)
  assert.equal(heading(await browser.open(back.href)), 'Finish on your phone')
  for (const odd of ['', '?login=x', '?login=a;b&code=c.d', '?login=a&code=c.d%23Intent;package=evil;end']) {
    assert.equal((await browser.open(`${service.url}/c/back${odd}`)).status, 400, odd)
  }
  assert.equal((await phone.finish(login, codeIn(back))).status, 200)
})

test('a code is worth nothing without the sign-in it was made for, and works once', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac'), other = service.machine('mac')
  const [login, another] = [await mac.startLogin(), await other.startLogin()]
  const { back } = await new Browser(service).approve(login.url)
  const code = codeIn(back)
  await service.counts(true)
  assert.equal((await mac.finish({ ...login, secret: another.secret }, code)).code, 'unauthorized')
  assert.equal((await other.finish(another, code)).code, 'bad_request', 'with a sign-in of their own')
  for (const wrong of ['', 'x', undefined, spoil(code), login.login_id]) assert.equal((await mac.finish(login, wrong)).code, 'bad_request')
  // What joins is what the page showed.
  for (const changes of [{ name: 'another name' }, { proof: other.join().proof }, { cert: undefined }, { kind: 'device' }]) {
    assert.equal((await mac.finish(login, code, changes)).code, 'bad_request', JSON.stringify(changes))
  }
  assert.deepEqual((await service.counts()).calls, {}, 'guessing reaches no object')

  assert.equal((await mac.finish(login, code)).status, 200)
  assert.equal((await mac.finish(login, code)).status, 200, 'an answer that got lost')
  const second = new (Object.getPrototypeOf(mac).constructor)(service, 'machine', 'mac')
  assert.equal((await second.finish(login, code)).code, 'used', 'another computer on the same sign-in')
  // Pressed twice, it makes two codes of one sign-in.
  const { back: twice } = await new Browser(service).approve(login.url)
  assert.equal((await second.finish(login, codeIn(twice))).code, 'used')
  await mac.call('DELETE', `/v1/machines/${mac.id}`)
  assert.equal((await mac.finish(login, code)).code, 'used', 'whoever was removed needs GitHub again')
})

test('a code ends with its sign-in, and a canceled one asks nobody', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  const login = await mac.startLogin()
  const { back } = await new Browser(service).approve(login.url)
  await service.wait(10 * MINUTE)
  assert.equal((await mac.finish(login, codeIn(back))).code, 'expired')
  const next = await mac.startLogin()
  await service.counts(true)
  assert.equal((await mac.cancel(next)).status, 200)
  await assert.rejects(mac.waitLogin(next), { code: 'bad_request' })
  assert.deepEqual((await service.counts()).calls, {})
})

test('only our own button, pressed in the same browser, leads through GitHub', async t => {
  const service = await Service.start(t)
  const stranger = service.device('Somebody else’s phone')
  const login = await stranger.startLogin()
  const victim = new Browser(service)
  await victim.open(login.url)

  for (const headers of [{}, { origin: 'https://evil.example' }, { origin: 'null' }, { origin: service.url, 'sec-fetch-site': 'cross-site' }]) {
    const page = await victim.press(headers)
    assert.equal(page.status, 400, JSON.stringify(headers))
  }
  assert.equal(service.github.asked.length, 0)
  assert.equal(victim.cookies.size, 0)

  // The link back from GitHub, sent to somebody else: their browser has no cookie, or its own.
  const state = async browser => {
    const response = await service.request('POST', `/login/${login.login_id}`, { raw: true, headers: { origin: service.url } })
    const authorize = await fetch(response.headers.get('location'), { redirect: 'manual' })
    if (browser) browser.cookies.set(...response.headers.getSetCookie()[0].split(';')[0].split('='))
    return authorize.headers.get('location')
  }
  const back = await state()
  assert.equal((await victim.go('GET', back)).status, 400)
  await state(victim)
  assert.equal((await victim.go('GET', back)).status, 400)
  assert.equal((await victim.go('GET', back.replace(/state=[^&]+/, 'state=made.up'))).status, 400)
  assert.equal((await victim.go('GET', `${service.url}/login/callback`)).status, 400)
  assert.equal(service.github.issued.length, 0)
})

test('the page cannot be made to say something else', async t => {
  const service = await Service.start(t)
  const mac = service.machine('<img src=x onerror=alert(1)>"\'&\u202Egnp.exe\nsecond line')
  const login = await mac.startLogin()
  const page = await new Browser(service).open(login.url)
  assert.ok(page.html.includes('<bdi>&#60;img src=x onerror=alert(1)&#62;&#34;&#39;&#38; gnp.exe second line</bdi>'))
  const policy = page.headers.get('content-security-policy')
  assert.match(policy, /default-src 'none'/)
  assert.match(policy, /frame-ancestors 'none'/)
  assert.doesNotMatch(policy, /unsafe|script/)
  assert.doesNotMatch(page.html, /<script|http/)
  assert.equal(page.headers.get('x-frame-options'), 'DENY')
  assert.equal(page.headers.get('cache-control'), 'no-store')
})

test('cancelled, GitHub down, expired: each page says what to do', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  const login = await mac.startLogin('link')
  const waiting = await mac.waitLogin(login)
  const browser = new Browser(service)
  await browser.open(login.url)
  service.github.cancels = true
  const cancelled = await browser.press()
  assert.equal(heading(cancelled), 'Sign-in was cancelled')
  assert.ok(cancelled.html.includes(`href="/login/${login.login_id}"`))
  service.github.cancels = false
  // A code GitHub doesn't accept.
  const pressed = await service.request('POST', `/login/${login.login_id}`, { raw: true, headers: { origin: service.url } })
  browser.cookies.set(...pressed.headers.getSetCookie()[0].split(';')[0].split('='))
  const state = new URL(pressed.headers.get('location')).searchParams.get('state')
  const failed = await browser.go('GET', `${service.url}/login/callback?code=nonsense&state=${state}`)
  assert.equal(heading(failed), 'GitHub didn’t answer')

  await service.wait(10 * MINUTE)
  assert.equal(heading(await browser.press()), 'This sign-in has expired')
  assert.equal(heading(await browser.open(login.url)), 'This sign-in has expired')
  await service.wait(10 * MINUTE)
  await assert.rejects(mac.waitLogin(login), { code: 'expired' })
  await mac.cancel(login)
  await waiting.close()
  await service.lab('evict')
  assert.equal(service.storedRows('Login'), 0, 'nothing was stored')
})

test('made-up sign-ins are refused without waking any object', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  const login = await mac.startLogin('link')
  await service.counts(true)

  const forged = login.login_id.replace(/^./, first => first === 'A' ? 'B' : 'A')
  // The same bytes, spelled differently: behind this name's 43 bytes the last letter has two bits that mean nothing.
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const respelled = login.login_id.slice(0, -1) + letters[letters.indexOf(login.login_id.at(-1)) + 1]
  assert.equal(Buffer.from(respelled, 'base64url').toString('base64url'), login.login_id)
  const browser = new Browser(service)
  for (const id of ['x', forged, respelled, 'A'.repeat(43), '%00', 'a/b']) assert.ok((await browser.open(`${service.url}/login/${id}`)).status >= 400)
  for (const secret of ['x', login.secret.slice(1), mac.signingKey.replace(/\W/g, '')]) {
    await assert.rejects(mac.waitLogin({ ...login, secret }), { code: 'unauthorized' })
  }
  const bad = [
    { name: '' }, { name: 'n'.repeat(81) }, { name: 7 }, { way: undefined }, { way: 'browser' }, { port: undefined }, { port: 80 }, { port: 65_536 },
    { port: '49152' }, { port: 49152.5 }, { port: '49152@evil.example' }, { way: 'link' }, { way: 'phone' },
  ]
  for (const changes of bad) {
    const { status, code } = await service.request('POST', '/v1/logins', { body: { name: 'mac', way: 'desktop', port: PORT, ...changes } })
    assert.deepEqual([status, code], [400, 'bad_request'], JSON.stringify(changes))
  }
  for (const body of ['', '{', '[]', 'null', '"x"', `{"a":"${'x'.repeat(9000)}"}`]) {
    assert.equal((await service.request('POST', '/v1/logins', { body })).code, 'bad_request')
  }
  assert.deepEqual((await service.counts()).calls, {})
})

test('sign-ups can be switched off, and people who are in can still add things', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  await mac.signIn()
  await service.set({ vars: { SIGN_UP: 'off' } })
  assert.equal((await service.request('GET', '/v1/meta')).body.sign_up, false)
  for (const way of ['signIn', 'signInByLink']) assert.equal((await service.machine()[way]({ id: 2002, login: 'new' })).code, 'sign_up_off')
  assert.equal((await service.machine('second').signIn({ id: 1001, login: 'mona' })).status, 200)
})

test('without its secrets the service refuses clearly', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  await mac.signIn()
  const login = await mac.startLogin()
  const ticket = await mac.ticket()
  for (const name of ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'TICKET_KEY']) {
    await service.set({ vars: { GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', TICKET_KEY: 'k'.repeat(40), [name]: null } })
    const meta = await service.request('GET', '/v1/meta')
    assert.deepEqual([meta.status, meta.body.sign_up, meta.body.relay], [200, false, name !== 'TICKET_KEY'])
    assert.equal((await service.request('POST', '/v1/logins', { body: { name: 'mac', way: 'link' } })).code, 'sign_up_off')
    const page = await new Browser(service).open(login.url)
    assert.deepEqual([page.status, heading(page)], [503, 'Sign-in isn’t available'])
  }
  assert.equal((await mac.call('POST', '/v1/tickets', { link: true })).code, 'relay_off')
  assert.equal((await mac.call('POST', '/v1/invites', { for: 'device' })).code, 'relay_off')
  assert.equal(await (await mac.enter(ticket)).closed, 4006)
  // A key too short to trust counts as none.
  await service.set({ vars: { TICKET_KEY: 'short' } })
  assert.equal((await service.request('GET', '/v1/meta')).body.relay, false)
})

test('each address may try a few times a minute, and a refused try wakes nothing', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  await mac.signIn()
  const from = ip => ({ 'cf-connecting-ip': ip })
  await service.set({ rates: { RATE_SIGN_IN: 2 } })
  await service.counts(true)
  const tries = async ip => (await service.request('POST', '/v1/logins', { body: { name: 'mac', way: 'link' }, headers: from(ip) })).code
  assert.deepEqual([await tries('198.51.100.7'), await tries('198.51.100.7'), await tries('198.51.100.7')], [undefined, undefined, 'rate_limited'])
  assert.deepEqual([await tries('2001:db8:1:2::1'), await tries('2001:db8:1:2:ffff::2'), await tries('2001:db8:1:2:9:9:9:9')], [undefined, undefined, 'rate_limited'])
  assert.equal(await tries('2001:db8:1:3::1'), undefined)
  assert.deepEqual((await service.counts()).calls, {}, 'nor does one that is allowed')

  await service.set({ rates: { RATE_CALLER: 1 } })
  await service.counts(true)
  assert.equal((await mac.call('GET', '/v1/directory')).status, 200)
  assert.deepEqual([(await mac.call('GET', '/v1/directory')).code, (await service.counts()).calls['account.call']], ['rate_limited', 1])
})

test('the code in a QR leads to the app, and Android may open it there at once', async t => {
  const service = await Service.start(t)
  const browser = new Browser(service)
  const android = await browser.open(`${service.url}/c`)
  assert.equal(heading(android), 'Get Kybern for Android')
  assert.match(android.html, /href="https:\/\/github\.com\/Tresnanda\/kybern\/releases\/download\/mobile-android-dev\/kybern\.apk"/)
  assert.doesNotMatch(android.html, /<script/, 'the page cannot read what is behind #')
  const iphone = await browser.go('GET', `${service.url}/c`, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X)' })
  assert.equal(heading(iphone), 'Kybern isn’t on iPhone yet')
  assert.doesNotMatch(iphone.html, /kybern\.apk/)
  const links = await browser.go('GET', `${service.url}/.well-known/assetlinks.json`)
  assert.equal(links.headers.get('content-type'), 'application/json')
  assert.equal(JSON.parse(links.html)[0].target.package_name, 'dev.kybern.mobile')
})
