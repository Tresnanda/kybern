import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Browser, heading, MINUTE, Service } from './service.mjs'

test('a machine signs in through the page, and the one that waits is told', async t => {
  const service = await Service.start(t)
  const mac = service.machine('mac-mini')
  const login = await mac.startLogin()
  assert.match(login.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(Date.parse(login.expires_at), service.now + 10 * MINUTE)
  const waiting = await mac.waitLogin(login)

  const browser = new Browser(service)
  const page = await browser.open(login.url)
  assert.equal(heading(page), 'Add mac-mini?')
  assert.match(page.html, /mac-mini/)
  assert.ok(page.html.includes(login.code))
  assert.equal(service.github.asked.length, 0, 'nobody reaches GitHub before they saw the page')

  const last = await browser.press()
  assert.equal(heading(last), 'mac-mini is connected')
  assert.match(last.html, /You can close this page/)
  const done = await waiting.next()
  assert.equal(done.t, 'done')
  assert.deepEqual(done.account, { id: '1001', login: 'mona' })
  assert.deepEqual(done.directory.machines.map(({ id, name, cert }) => ({ id, name, cert })), [{ id: mac.id, name: 'mac-mini', cert: mac.join().cert }])
  assert.equal(await waiting.closed, 1000)

  const [asked] = service.github.asked
  assert.equal(asked.scope, undefined)
  const kept = service.stored()
  assert.equal(kept.includes(service.github.issued[0]), false, "GitHub's token is not stored")
  assert.ok(kept.includes(mac.id), 'the search above looks in the right place')
})

test('the answer waits for a client that was not listening, and the page cannot be used twice', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  const login = await mac.startLogin()
  const browser = new Browser(service)
  await browser.open(login.url)
  await browser.press()
  const late = await (await mac.waitLogin(login)).next()
  assert.equal(late.t, 'done')
  assert.equal(late.directory.machines.length, 1)
  assert.equal(heading(await browser.press()), 'This sign-in is finished')
  assert.equal(heading(await browser.open(login.url)), 'This sign-in is finished')
})

test('only our own button, pressed in the same browser, leads through GitHub', async t => {
  const service = await Service.start(t)
  const stranger = service.device('Somebody else’s phone')
  const login = await stranger.startLogin()
  const waiting = await stranger.waitLogin(login)
  const victim = new Browser(service)
  await victim.open(login.url)

  for (const headers of [{}, { origin: 'https://evil.example' }, { origin: 'null' }, { origin: service.url, 'sec-fetch-site': 'cross-site' }]) {
    const page = await victim.press(headers)
    assert.equal(page.status, 400, JSON.stringify(headers))
  }
  assert.equal(service.github.asked.length, 0)
  assert.equal(victim.cookies.size, 0)

  // The link back from GitHub, sent to somebody else: their browser has no cookie, or its own.
  const attacker = new Browser(service)
  await attacker.open(login.url)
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

  await stranger.service.request('DELETE', `/v1/logins/${login.login_id}`, { headers: { authorization: `Bearer ${login.secret}` } })
  assert.deepEqual(await waiting.next(), { t: 'failed', code: 'expired' })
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
  const login = await mac.startLogin()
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
  await service.ring('login', login.login_id)
  assert.deepEqual(await waiting.next(), { t: 'failed', code: 'expired' })
  await assert.rejects(mac.waitLogin(login), { code: 'expired' })
  assert.equal(service.stored().includes(mac.id), false, 'an expired sign-in leaves nothing behind')
})

test('made-up sign-ins are refused without waking any object', async t => {
  const service = await Service.start(t)
  const mac = service.machine()
  const login = await mac.startLogin()
  const other = service.machine()
  await service.counts(true)

  const forged = login.login_id.replace(/^./, first => first === 'A' ? 'B' : 'A')
  // The same bytes, spelled differently: the last letter of 43 has two bits that mean nothing.
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const respelled = login.login_id.slice(0, -1) + letters[letters.indexOf(login.login_id.at(-1)) + 1]
  const browser = new Browser(service)
  for (const id of ['x', forged, respelled, 'A'.repeat(43), '%00', 'a/b']) assert.ok((await browser.open(`${service.url}/login/${id}`)).status >= 400)
  for (const secret of ['x', login.secret.slice(1), other.signingKey.replace(/\W/g, '')]) {
    await assert.rejects(mac.waitLogin({ ...login, secret }), { code: 'unauthorized' })
  }
  const bad = [
    { proof: other.join().proof }, { cert: other.join().cert }, { cert: undefined }, { kind: 'phone' }, { id: 'a b' }, { id: '' }, { id: 'x'.repeat(81) },
    { id: 'constructor' }, { name: '' }, { name: 'n'.repeat(81) }, { name: 7 }, { os: undefined }, { signing_key: 'AAAA' }, { connect_key: 'no' },
    { connect_key: other.join().connect_key },
  ]
  for (const changes of bad) {
    const { status, code } = await service.request('POST', '/v1/logins', { body: mac.join(changes) })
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
  const { t: answer, code, page } = await service.machine().signIn({ id: 2002, login: 'new' })
  assert.deepEqual([answer, code, heading(page)], ['failed', 'sign_up_off', 'New accounts are paused'])
  assert.equal((await service.machine('second').signIn({ id: 1001, login: 'mona' })).t, 'done')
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
    assert.equal((await service.request('POST', '/v1/logins', { body: mac.join() })).code, 'sign_up_off')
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
  const tries = async ip => (await service.request('POST', '/v1/logins', { body: mac.join(), headers: from(ip) })).code
  assert.deepEqual([await tries('198.51.100.7'), await tries('198.51.100.7'), await tries('198.51.100.7')], [undefined, undefined, 'rate_limited'])
  assert.deepEqual([await tries('2001:db8:1:2::1'), await tries('2001:db8:1:2:ffff::2'), await tries('2001:db8:1:2:9:9:9:9')], [undefined, undefined, 'rate_limited'])
  assert.equal(await tries('2001:db8:1:3::1'), undefined)
  assert.equal((await service.counts()).calls['login.start'], 5)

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
  assert.match(android.html, /href="https:\/\/github\.com\/Tresnanda\/kybern\/releases\/download\/mobile-android\/kybern\.apk"/)
  assert.doesNotMatch(android.html, /<script/, 'the page cannot read what is behind #')
  const iphone = await browser.go('GET', `${service.url}/c`, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X)' })
  assert.equal(heading(iphone), 'Kybern isn’t on iPhone yet')
  assert.doesNotMatch(iphone.html, /kybern\.apk/)
  const links = await browser.go('GET', `${service.url}/.well-known/assetlinks.json`)
  assert.equal(links.headers.get('content-type'), 'application/json')
  assert.equal(JSON.parse(links.html)[0].target.package_name, 'dev.kybern.mobile')
})
