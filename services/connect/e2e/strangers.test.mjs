// Who a sign-in lets in. The first two are attacks that once worked: GitHub asks nothing of somebody who used it before, so a
// link is opened and approved with one press, whoever it came from.
import assert from 'node:assert/strict'
import test from 'node:test'
import { World } from './world.mjs'

/** The phones and computers on an account, once `mine` is: whatever joined before it would be there too. */
const listedWith = async (daemon, mine) => {
  const { devices, machines } = await daemon.connectStatus('the own one', status => [...status.devices, ...status.machines].some(({ id }) => id === mine))
  return [...machines, ...devices].map(({ id }) => id).sort()
}
/** What the app of `daemon`'s computer gets for another one: a token, or the problem. */
const grant = (daemon, to) => daemon.call('network.client_grant', { machine_id: to.id, device_id: 'desktop' })
  .then(({ token }) => ({ token }), error => ({ problem: error.data.problem }))

test("a stranger's sign-in link, opened by a person who is signed in to GitHub, gives the stranger nothing", async t => {
  const world = await World.start(t)
  const mac = await world.daemon('studio')
  await mac.signIn()
  const stranger = world.phone({ name: 'Somebody else’s' }), mine = world.phone({ name: 'Pixel 8' })
  const { url, done } = await stranger.connect.signIn(world.url)
  done.catch(() => {})
  // The person presses the button, and GitHub asks nothing. Their own phone opens the link that comes back.
  const { back } = await world.approveInBrowser(url)
  const calls = world.tap.heard.length
  assert.equal(await mine.connect.returned(back.href), 'not_mine')
  assert.equal(world.tap.heard.length, calls, 'and it says nothing about it to the service')
  await mine.redeem(await mac.invite())
  assert.deepEqual(await listedWith(mac, mine.id), [mac.id, mine.id].sort(), "the stranger's phone is not on the account")
  assert.equal(stranger.connect.account, undefined)

  // The same with a stranger's computer: its link ends at this one, where nobody waits for it.
  const theirs = await world.daemon('theirs')
  const { url: computer } = await theirs.call('connect.sign_in')
  const left = await world.leaveGithub(computer)
  assert.equal(left.hostname, '127.0.0.1')
  await mac.call('connect.sign_out')
  const { url: own } = await mac.call('connect.sign_in')
  const at = await world.leaveGithub(own)
  const visited = await fetch(at.origin + left.pathname + left.search, { redirect: 'manual' })
  assert.equal(visited.status, 404, 'also when somebody waits for a sign-in of their own there')
  assert.equal((await theirs.call('connect.status')).account, undefined)
  assert.equal((await mac.call('connect.status')).state, 'signing_in')
})

test('whoever opens the link of a computer first does not get the computer', async t => {
  const world = await World.start(t)
  const server = await world.daemon('server')
  const { url } = await server.startByLink()
  const me = world.github.user
  world.github.user = { id: 666, login: 'stranger' }
  await world.approveInBrowser(url)
  const { account, sign_in } = await server.connectStatus('who signed in', status => status.account || status.sign_in?.signed_in)
  assert.equal(account, undefined, "the computer is not on the stranger's account")
  assert.equal(sign_in.signed_in.login, 'stranger', 'its owner is asked whether that is them')
  // The owner opens it too, a moment later: the question stays what it was.
  world.github.user = me
  await world.approveInBrowser(url)
  await server.call('connect.sign_in.answer', { account_id: '666', yes: false })
  const after = await server.call('connect.status')
  assert.deepEqual([after.state, after.account, after.sign_in], ['signed_out', undefined, undefined])
  assert.ok(!world.known().includes(server.id), 'the service never heard which computer it was')
})

test('the app on a computer signs in with the browser on it, and not before that came back', async t => {
  const world = await World.start(t)
  const mac = await world.daemon('studio')
  const { url } = await mac.call('connect.sign_in')
  const back = await world.leaveGithub(url)
  assert.equal((await mac.call('connect.status')).state, 'signing_in')
  const page = await world.visit(back.href)
  assert.match(page.html, /Your computer is connected/)
  const { machines } = await mac.online()
  assert.deepEqual(machines.map(({ id, unconfirmed }) => [id, unconfirmed]), [[mac.id, undefined]])
  await assert.rejects(fetch(back.href), 'nothing listens there any more')
})

test('kybern connect asks who signed in, and only a yes goes on', async t => {
  const world = await World.start(t)
  const server = await world.daemon('server')
  for (const [typed, holds] of [['maybe\nno\n', false], ['yes\n', true]]) {
    const terminal = server.cli(['connect'], { terminal: true })
    await world.approveInBrowser(await terminal.link())
    await terminal.says('Signed in as @mona. Is this you?')
    assert.equal((await server.call('connect.status')).account, undefined)
    terminal.type(typed)
    const { code, said } = await terminal.ended
    assert.equal(code, holds ? 0 : 1, said)
    assert.match(said, holds ? /Signed in as mona[\s\S]*can't connect to your other computers until you allow it/ : /Nothing was added/)
    assert.equal(!!(await server.call('connect.status')).account, holds)
  }
})

test('without a terminal the name is given beforehand, and another one is refused', async t => {
  const world = await World.start(t)
  const server = await world.daemon('server')
  const bare = await server.cli(['connect']).ended
  assert.equal(bare.code, 1)
  assert.match(bare.said, /kybern connect --as <your GitHub name>/)
  assert.equal((await server.call('connect.status')).sign_in, undefined, 'nothing was started')

  const wrong = server.cli(['connect', '--as', 'octocat'])
  await world.approveInBrowser(await wrong.link())
  const refused = await wrong.ended
  assert.equal(refused.code, 1)
  assert.match(refused.said, /@mona signed in, not @octocat\. Nothing was added\./)
  assert.equal((await server.call('connect.status')).state, 'signed_out')

  const right = server.cli(['connect', '--as', '@Mona'])
  await world.approveInBrowser(await right.link())
  assert.equal((await right.ended).code, 0)
  assert.equal((await server.online()).account.login, 'mona')
})

test('the next computer by link is allowed on one that is there, or not at all', async t => {
  const world = await World.start(t)
  const [mac, server] = await Promise.all([world.daemon('studio'), world.daemon('server')])
  await mac.signIn()
  await mac.online()
  const ask = async () => {
    const terminal = server.cli(['connect', '--as', 'mona'])
    await world.approveInBrowser(await terminal.link())
    const code = (await terminal.says(/It shows the code (\d{4})\./))[1]
    const { waiting, machines } = await mac.connectStatus('a computer that asks', status => status.waiting.length)
    assert.deepEqual(waiting.map(({ kind, device_id, code }) => [kind, device_id, code]), [['join', server.id, code]])
    assert.deepEqual(machines.map(({ id }) => id), [mac.id])
    return { terminal, code }
  }

  const no = await ask()
  assert.match(no.terminal.text(), /Allow this computer on \S/)
  await mac.call('connect.decide', { device_id: server.id, allow: false, code: no.code })
  const refused = await no.terminal.ended
  assert.equal(refused.code, 1)
  assert.match(refused.said, /This computer wasn't allowed\. Nothing was added\./)

  const yes = await ask()
  const allowed = await mac.cli(['connect', 'allow', yes.code]).ended
  assert.match(allowed.said, / is added to your account/)
  assert.equal((await yes.terminal.ended).code, 0)
  await server.online()
  const { machines, joined } = await mac.connectStatus('the computer', status => status.machines.length === 2)
  assert.deepEqual([machines.some(({ unconfirmed }) => unconfirmed), joined], [false, undefined])
  assert.ok((await grant(server, mac)).token, 'allowed once, it reaches the other one')
  assert.ok((await grant(mac, server)).token)
})

test('the first computer by link is reached by the others, and reaches none until one allowed it', async t => {
  const world = await World.start(t)
  // A stranger's, as far as anybody can tell: nobody was there to allow it.
  const [first, mac, desk] = await Promise.all([world.daemon('first'), world.daemon('studio'), world.daemon('desk')])
  await first.signInByLink()
  await mac.signIn()
  await desk.signIn()
  await first.connectStatus('the others', status => status.machines.length === 3)
  assert.ok((await grant(mac, first)).token, 'others reach it')
  assert.ok((await grant(mac, desk)).token)
  assert.ok((await grant(desk, mac)).token, 'a computer that signed in with its own app needs nothing')
  const phone = world.phone()
  await phone.signIn()
  void phone.set.ensureAll()
  for (const daemon of [first, mac]) await phone.reaches(daemon.id, 'connect')
  // A phone that it brings is as unknown as it is.
  const brought = world.phone({ name: 'brought' })
  await brought.redeem(await first.invite())
  void brought.set.ensureAll()
  await brought.reaches(first.id, 'connect')
  await brought.sees(mac.id, 'that it has to wait', machine => machine?.error?.code === 'waiting_for_approval')

  const { problem } = await grant(first, mac)
  assert.equal(problem.kind, 'waiting_for_approval')
  const { waiting } = await mac.connectStatus('who asks', status => status.waiting.some(({ device_id }) => device_id === first.id))
  const asking = waiting.find(({ device_id }) => device_id === first.id)
  assert.deepEqual([asking.kind, asking.code], ['connect', problem.action.params.code])
  await mac.call('connect.decide', { device_id: first.id, allow: true, code: asking.code })
  assert.ok((await grant(first, mac)).token)
  await desk.connectStatus('that it was allowed', status => !status.machines.find(({ id }) => id === first.id).unconfirmed)
  assert.ok((await grant(first, desk)).token, 'once is enough for all of them')
})
