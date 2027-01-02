# Kybern Connect: the service

A Cloudflare Worker with four kinds of Durable Objects. It knows accounts, machines and devices, and passes on bytes it
can't read. The contract is [`docs/design/connect.md`](../../docs/design/connect.md).

| File | What |
| --- | --- |
| `src/worker.ts` | Every route. Refuses what it can before an object is touched. |
| `src/room.ts` | One per host: forwards between the host's link and its peers. |
| `src/account.ts` | One per person: machines, devices, invites, the person's day. |
| `src/login.ts` | One per sign-in by link, from GitHub's answer on, gone after twenty minutes. |
| `src/meter.ts` | One: the whole service's day. |
| `local/` | The service on this computer, on the real runtime, and a pretend GitHub. |
| `e2e/` | Everything between a phone and an agent, with real `kybernd` processes. |

## Run and test

```sh
pnpm install
pnpm dev                 # http://127.0.0.1:8787 with a pretend GitHub that always says yes
pnpm typecheck
pnpm test                # on workerd, about 15 seconds, most of it the room that has to fall asleep
pnpm test:asleep         # the same, with every object taken out of memory before each step
```

`node local/serve.mjs --port 0` picks a port and prints `{"url","github"}` when it is ready, for tests of other parts.
Variables of the service can be set in its environment. `--lab` adds the routes under `/lab/` that the tests here use to
set the clock (`POST /lab/set {"now": ms}`) and limits (`{"vars": {…}}`).

## From end to end

```sh
cargo build -p kybern                    # or name a kybernd with its kybern beside it: KYBERND=/path/to/kybernd
pnpm test:e2e                            # under half a minute
node e2e/measure.mjs                     # messages a minute of the phone app, idle and at work
```

`e2e/connect.test.mjs` plays what a person does through the shared client's machine set: signing in, a scanned link, a
network, coming home and leaving, removal, approval, a changed key and every limit. `e2e/strangers.test.mjs` is about who a
sign-in lets in: the attacks that once worked, and `kybern connect` in a terminal. `e2e/messages.test.mjs` runs the phone
app's own runtime and holds a budget for what it costs. Only GitHub, Tailscale and the agent (`e2e/agent.mjs`) are pretended.
A tap in front of the service records all that reaches it. It needs Linux, where `127.x.0.n` are addresses of this computer.
`E2E_KEEP=1` keeps the folder with the daemons' logs, `E2E_LOG=kybern=debug` makes them say more.

## Rules for a change

The service runs on the free plan and must never cost anything. Before changing `room.ts`, read "Cost rules" in the
contract. In a room: no `accept()`, timers, alarms, `fetch` or storage, and no state outside the sockets' attachments.
`test/sleep.test.mjs` and `test/cost.test.mjs` fail otherwise.

Messages are handed out in leases (`LEASE`) and counted as used at that moment, so anything that gets lost makes the
service stop early and never run over.

## Deploy

Needs a Cloudflare account **without a paid plan** and a GitHub OAuth app whose callback is
`https://connect.usekybern.dev/login/callback`.

```sh
pnpm dlx wrangler@4.177.0 login
pnpm run deploy
pnpm dlx wrangler@4.177.0 secret put GITHUB_CLIENT_ID
pnpm dlx wrangler@4.177.0 secret put GITHUB_CLIENT_SECRET
openssl rand -base64 48 | pnpm dlx wrangler@4.177.0 secret put TICKET_KEY     # at least 32 characters
```

Until all three secrets are there, `GET /v1/meta` says `sign_up: false`, and sign-ins are refused. A new `TICKET_KEY`
ends open tickets, invites and sign-ins, and nothing else.

## Variables

In `wrangler.jsonc`. Deploying puts back what the file says, so change it there too after a change in the dashboard.

| Variable | Default | |
| --- | --- | --- |
| `RELAY` | `on` | Anything else closes the relay at once. |
| `SIGN_UP` | `on` | Anything else refuses new accounts. Existing ones go on. |
| `MACHINES`, `DEVICES` | 10, 32 | For each account |
| `PEERS` | 16 | For each room |
| `MESSAGE_BYTES` | 1048576 | One relay message |
| `ACCOUNT_MESSAGES` | 100000 | For each account and UTC day |
| `ACCOUNT_CONNECTIONS` | 2000 | Sockets an account may open in a day |
| `SERVICE_MESSAGES` | 1500000 | For everyone together and UTC day |
| `LEASE` | 250 | Messages handed to a socket at a time |

`GITHUB_BASE_URL` names a pretend GitHub, for tests only.

## Abuse

`ratelimits` in `wrangler.jsonc` are Cloudflare's own counters and need no object: 120 calls a minute for each address,
10 sign-ins or invites, and for each member 60 signed calls and 60 sockets. They count per Cloudflare location and roughly.

They don't stop a flood from many addresses. Each refused call still uses one of the free plan's 100,000 Worker requests a
day, and when those are gone the service is down until 00:00 UTC. It costs nothing then either.

Two rules in front of the Worker stop calls before they count. They are only in the Cloudflare dashboard (`usekybern.dev`,
Security → Security rules), and deploying doesn't touch them:

| Rule | What it blocks |
| --- | --- |
| Connect: one address, 40 requests in 10 seconds | More than that from one address, for 10 seconds |
| Connect: only its own addresses | Every path but `/v1/…`, `/login/…`, `/c`, `/c/back`, `/privacy` and `/.well-known/assetlinks.json` |

**A new path outside that list has to be added to the second rule before it is deployed**, or Cloudflare answers it with 403.
On the first day, 586 of the 596 calls that got a 401 were for paths the service never had.

## What is logged

Nothing: observability is off, and the code writes no logs. Addresses go to Cloudflare's rate limiter and nowhere else.

## Reading what was billed

With an API token that may read account analytics. Data arrives some minutes late, so leave the last ten minutes out of a
comparison, and always filter by date.

```graphql
# POST https://api.cloudflare.com/client/v4/graphql with {"query": "…"} and Authorization: Bearer <token>
{ viewer { accounts(filter: { accountTag: "ACCOUNT_ID" }) {
  time: durableObjectsPeriodicGroups(limit: 100, filter: { date_geq: "2027-01-02", date_leq: "2027-01-03" }) {
    dimensions { date } sum { duration activeTime inboundWebsocketMsgCount }
  }
  calls: durableObjectsInvocationsAdaptiveGroups(limit: 100, filter: { date_geq: "2027-01-02", date_leq: "2027-01-03" }) {
    dimensions { date type } sum { requests }
  }
} } }
```

`duration` is the billed time in GB-s, of 13,000 a day. `type: hibernation` counts events that woke a sleeping object;
Cloudflare's documentation says that messages on sockets that can sleep are counted there, so look at both.

An hour of streaming at 4 messages a second should stay near 0.3 GB-s, and a day of idle links near nothing. A room that
doesn't sleep costs about 450 GB-s an hour for each linked machine. If that shows up, set `RELAY` to `off` and look at the
last change.
