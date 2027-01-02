# Kybern Connect

Sign in once with GitHub and reach your computers from anywhere. What it does for people, what was agreed and what is out
of scope is in [issue #569](https://github.com/Tresnanda/kybern/issues/569); this document is the contract its parts are
built against. Change it first, in its own commit, when a part needs something else.

## Words

| Word | Meaning |
| --- | --- |
| **Service** | The Cloudflare Worker in `services/connect`. It knows accounts, machines and devices, and forwards bytes it can't read. |
| **Account** | One GitHub user, keyed by GitHub's numeric id. |
| **Machine** | A `kybernd` that signed in. Its id is the machine id of the network (`environment_id`). |
| **Device** | A phone that signed in. A desktop app is no device: it uses its own daemon, which is a machine. |
| **Peer** | The side that dials: a device or another machine. The side that answers is the **host**. |
| **Room** | One Durable Object per host. It holds the host's **link** (one socket) and one socket per peer. |
| **Channel** | One encrypted connection between a peer and a host, through a room. |

## Parts

```
phone ── TypeScript channel ─┐                     ┌─ link ── kybernd (host) ── its own listener
                             ├── room (service) ───┤
desktop ─ its local kybernd ─┘   forwards bytes    └─ sees: who, when, how much. Never what.
```

- `services/connect`: the service. Own package, own deploy, not in the Cargo workspace or the release trains.
- `crates/kybern-daemon/src/connect/`: `noise` and `channel` (encryption, streams), `link` (the host's socket), `dial`
  (this daemon as a peer), `account` (sign-in, directory, devices, approval), `api` (signed calls to the service).
- `packages/kybern-client/src/connect/`: the same channel in TypeScript for the phone, and later the browser.
- The RPC methods below are all the apps see.

## Cost rules

A connected, idle machine costs no running time; forwarding reads and writes no storage; nothing is ever billed. The rules
are in the issue. What they mean for the code:

- Rooms use `acceptWebSocket`, tags and attachments. No timers, alarms, `fetch` or outgoing sockets. State that must
  outlive sleep is in the attachment (16 KiB at most).
- The one exception: a room makes a short call to its account object when a socket opens, when it closes, and once per
  250 forwarded messages (**lease**). Nothing else.
- Bad paths, tickets and signatures are refused in the Worker, before any object is touched.
- Keep-alive: protocol pings from daemons every 30 s; the text `p`, answered `q` by `setWebSocketAutoResponse`, from phones.

## Keys

| Key | Made by | Used for |
| --- | --- | --- |
| Machine signing key (Ed25519) | exists (`network/keys.rs`) | Signs API calls and the machine's Connect key |
| Machine Connect key (X25519) | new, beside it, same protection | Noise static key |
| Device signing key (Ed25519) | phone, secure store | Signs API calls |
| Device Connect key (X25519) | phone, secure store | Noise static key |

`cert` = Ed25519 by the machine signing key over `"kybern-connect-key-v1\0" ‖ machine_id ‖ "\0" ‖ connect_key (32 bytes)`.
A peer checks it, and pins the signing key: from the QR link, from the network's membership set, from a saved
`MachineRecord.signingKey`, or else from the directory the first time. A different key later is refused (`key_changed`).
A pin stays while the service leaves the machine out, and across sign-ins; a person removing the machine ends it. A phone
that knows a computer only by its address has no key for it, so it never sends that computer's token over Connect: it asks
for one of its own.

All keys and signatures on the wire are standard base64 unless said otherwise. Ids are strings of 1 to 80 characters from
`[A-Za-z0-9._:-]`.

## Service API

JSON over HTTPS under the service's base address. Errors are `{"error":{"code":"…"}}` with a fitting status.

**Signed calls** carry `Authorization: Kybern1 <account>.<id>.<unix seconds>.<signature b64url>`, where the signature is
Ed25519 over `"kybern-connect-api-v1\0" ‖ ORIGIN ‖ "\n" ‖ METHOD ‖ "\n" ‖ path with query ‖ "\n" ‖ seconds ‖ "\n" ‖ hex sha256 of the body`.
`ORIGIN` is the service's, as `https://connect.usekybern.dev`, so a signature for one service is worthless at another.
Accepted within 60 s either way. `<account>` routes the call to its account object without a lookup. Format, time and rate
are checked before that object is touched, the signature in it, as the key is there.

The login secret travels as `Authorization: Bearer <secret>`, or, where headers can't be set, as the subprotocols
`kybern.connect.v1` and `secret.<secret>`; the service answers the first, as on a relay socket.

| Call | Who | What |
| --- | --- | --- |
| `GET /v1/meta` | anyone | `{version: 1, relay: bool, sign_up: bool, limits: {...}}`. Answered by the Worker alone. |
| `POST /v1/logins` | anyone | `{name, way, port?}` → `{login_id, secret, url, code, expires_at}`. `way` is below. `url` is a page on the service, `code` is `XXXX-XXXX`. Ten minutes. Nothing is stored. |
| `GET /login/{id}` | browser | Shows the name of what is being added, with the code by way `link`, and "Continue with GitHub". Then GitHub, then what `way` says. |
| `GET /v1/logins/{id}/wait` | login secret | Way `link` only. WebSocket: `{"t":"signed_in","account":Account,"code"}` when GitHub answered, `{"t":"decided"}` when somebody allowed or refused it, `{"t":"failed","code"}`. Opened again it says `signed_in` again. |
| `POST /v1/logins/{id}/finish` | login secret | `{code, join: Join}` → `Joined`, or `202 {waiting: true, code, machines: string[], expires_at}` while a computer of the account has to allow it. Ask again after `decided`, and after opening the socket again. |
| `DELETE /v1/logins/{id}` | login secret | Gives up, also while it waits to be allowed. |
| `POST /v1/waiting/{id}` | machine | `{allow, code}`: answers for a computer that waits to be added. `not_found` when another one waits under that id by now. |
| `POST /v1/machines/{id}/confirm`, `/v1/devices/{id}/confirm` | machine | Ends `unconfirmed` of an entry. Only by a machine that isn't unconfirmed itself. |
| `GET /privacy` | browser | What the service stores and sees. |
| `POST /v1/invites` | machine | `{for: "device" \| "machine"}` → `{invite, expires_at}`. Once, five minutes. |
| `POST /v1/invites/redeem` | anyone | `{invite, join: Join}` → `Joined`. |
| `GET /v1/directory` | signed | `Directory` |
| `POST /v1/tickets` | signed | `{host: machine_id}` or `{link: true}` → `{url, ticket, directory?}`. `url` is the WebSocket, the ticket lasts 60 s. `directory` comes with a link ticket. |
| `PATCH /v1/self` | signed | `{name}` |
| `DELETE /v1/machines/{id}`, `/v1/devices/{id}` | signed | Removes it, closes its sockets, tells every linked machine. |
| `DELETE /v1/account` | signed | Deletes everything stored about the account. Only how much of the day it used stays until 00:00 UTC, or deleting would start the day anew. |

```ts
type Join = { kind: "machine" | "device"; id: string; name: string; os: string; signing_key: string; connect_key: string;
  cert?: string /* machines */; proof: string /* Ed25519 over "kybern-connect-join-v1\0" ‖ kind ‖ "\0" ‖ id ‖ "\0" ‖ connect_key (32 bytes) */ }
type Joined = { account: Account; directory: Directory }
type Account = { id: string /* GitHub's numeric id */; login: string }
type Directory = { revision: number; account: Account; machines: Machine[]; devices: Device[];
  waiting?: Waiting[] /* for machines alone, when there are any */ }
type Machine = { id: string; name: string; os: string; signing_key: string; connect_key: string; cert: string;
  added_at: string; last_active_at: string; online: boolean; unconfirmed?: true }
type Device = { id: string; name: string; os: string; connect_key: string; signing_key: string; added_at: string; last_active_at: string;
  unconfirmed?: true }
type Waiting = { id: string; name: string; os: string; signing_key: string; connect_key: string; code: string /* four digits */;
  asked_at: string; expires_at: string }
```

`revision` is a 64-bit number that only rises. Links get a new directory when an entry is added, changed or removed, not when
`online` or `last_active_at` change; `GET /v1/directory` has those. Machines and devices share one set of ids.

An id that exists in the account with another signing key is refused (`id_taken`), never replaced. Error codes: `bad_request`,
`unauthorized`, `not_found`, `expired`, `used`, `id_taken`, `too_many_machines`, `too_many_devices`, `sign_up_off`,
`relay_off`, `person_limit`, `service_limit`, `rate_limited`, `unavailable`, `refused`, `too_many_waiting`. A signed call by someone who was removed gets
`unauthorized`; `expired` with status 401 means the caller's clock is wrong.

GitHub is asked for no scopes. Its token is used for one `GET /user` and dropped.

### Signing in

Anybody can start a sign-in, send its link to somebody who is signed in to GitHub, and GitHub asks nothing. So **GitHub's
answer alone never adds anything.** It makes a **code**, and only the one that holds both the code and the login secret can
finish. The ways differ in where the code goes and in what it takes after that.

| `way` | For | After GitHub |
| --- | --- | --- |
| `desktop`, `port` 1024 to 65535 | a machine | The browser goes to `http://127.0.0.1:<port>/connect/back?login=<login_id>&code=<code>`. Nothing but the port is taken from the caller. |
| `phone` | a device | The browser goes to `<service>/c/back?login=<login_id>&code=<code>`, which Android opens in the app. The page has a button for a browser that stays there. |
| `link` | a machine | The code goes to the socket of whoever started it, with who signed in. The person is asked there, and only a yes finishes. |

- **Returned to the app** (`desktop`, `phone`): the browser leads to the app on the device it runs on itself. A link opened
  elsewhere ends where nobody waits for it. An app that gets a code for a sign-in it didn't start ignores it and tells the
  service nothing. The listener is on loopback, for one sign-in, and closes with it. It sends the browser on to
  `/login/done`, or `/login/done?problem=<error code>`.
- **By link** (`kybern connect`, and a browser on another computer): a device can't use it. "Signed in as @octocat. Is this
  you?" has to be answered; no answer is none. If the account has a computer, one of them has to **allow** the new one, which
  shows the same four digits. Until then it isn't in the directory and hears only that it waits, the digits, and what the
  computers are called that can allow it. Four can wait at a time, ten minutes each.
- The first computer of an account has nobody to allow it. It may be a stranger's, so it is **unconfirmed** when it came by
  link: others reach it, but on each of them it has to be allowed first. So is what an unconfirmed machine invites or allows.
  It ends when a computer that is confirmed allows it once, when such a one invites it, or when somebody signs in on it by way
  `desktop`.

The id of a sign-in holds its way and the name, signed by the service, so that starting one stores nothing and the page needs
no object. A code is signed too, holds for one sign-in, one account and ten minutes, works once, and is refused when the account was
deleted after it was made. It can't be guessed, and a wrong one reaches no object. What is stored before somebody finishes is,
for `link` alone, who signed in and the code, for twenty minutes.

**Cost.** Starting: no row. `desktop` and `phone`: no object until the code comes back. `link`: one object, two rows when GitHub
answered. Somebody who waits is told of to the linked machines with one row and one short call to each room; no alarm, and no
note for rooms that couldn't be told, because the next directory has it too.

**Limits** (Worker variables, so they change without an app update): 10 machines, 32 devices, 100,000 messages per account
and day, 1,500,000 for the service and day, 1 MiB per relay message, 16 peers per room. Days are UTC. `relay` and `sign_up`
are switches.

## Relay socket

`wss://…/v1/relay` with the subprotocols `kybern.connect.v1` and `ticket.<ticket>`; the service answers the first. The
ticket is `<payload b64url>.<HMAC-SHA256 b64url>` with the room, the role, the peer and the expiry.

**Text messages are between the service and one side. Binary messages are forwarded.**

| To | Message | Meaning |
| --- | --- | --- |
| host | `{"t":"directory","directory":Directory}` | First message on a link, and after every change, also of `waiting`. |
| host | `{"t":"open","ch":n,"peer":{"kind","id"}}` | A peer connected. `ch` is a u32, never reused on a link. |
| host | `{"t":"close","ch":n}` | It left. |
| service | `{"t":"close","ch":n,"code":c}` | The host ends a channel. |
| peer | `{"t":"ready"}` | The host is linked and was told about this peer. Start the handshake now, also when it comes again. |
| peer | `{"t":"waiting"}` | The host is not linked. Keep the socket; `ready` follows when it returns. |

Binary on the link is `ch (u32 BE) ‖ relay message`; on a peer's socket it is the relay message alone. A new link replaces
the old one, and every waiting peer gets `ready`. Bytes of an old channel can still reach the new host: until a valid
message 1 came on a channel, the host drops what it can't read instead of ending the channel.

Close codes: 4001 replaced, 4003 removed, 4004 `person_limit`, 4005 `service_limit`, 4006 `relay_off`, 4007 bad message,
4008 too many peers, 1001 the host was removed from the account, 1013 try again soon. A newer socket of the same peer
replaces the older one with 4001. The close frame is the end of a socket; the connection under it may linger for seconds.
After 4003 nobody dials again by itself. After 4004, 4005 and 4006 a client waits until 00:00 UTC or a
person's tap. Otherwise reconnect at 1, 2, 4 … 300 s, each with a random spread of half.

## Channel

`Noise_IK_25519_ChaChaPoly_SHA256`. The peer starts. Prologue: `"kybern-connect-v1\0" ‖ host id ‖ "\0" ‖ peer id`.

1. Peer → host, payload JSON `{"v":1,"invite":"…"?}`. `invite` is the secret from a scanned link.
2. Host → peer, payload JSON `{"v":1}` or `{"v":1,"error":"unknown_peer" | "version"}`.

The host answers only when the static key in message 1 is the `connect_key` its directory has for the peer named in `open`.
Message 1 can be replayed, so the host does nothing because of it until the first transport message decrypts. Each
handshake message is one relay message.

After that a relay message is one or more **records**: `length (u16 BE) ‖ ciphertext`, each at most 65,535 bytes of
ciphertext, in order, in one relay message of at most 1 MiB. Any failure to decrypt ends the channel. A record's plaintext
is at most 16 KiB from a host, because a phone can't pause inside a record. It is one or more **frames**: `type (u8) ‖ stream (u32 BE) ‖ length (u32 BE) ‖ body`; a frame may span records.

| Type | Body |
| --- | --- |
| 1 open | JSON `{"kind":"ws"\|"http","method"?,"path","headers":[[k,v]]}` |
| 2 head | JSON `{"status","headers":[[k,v]]}`: the answer to an HTTP stream |
| 3 binary | Bytes of a body, or one whole WebSocket message |
| 4 text | One whole WebSocket text message |
| 5 end | Empty: no more from this side |
| 6 reset | JSON `{"code","status"?}`: both directions are over. `status` is the HTTP status when a WebSocket was refused |
| 7 credit | u32 BE bytes the sender may send more |

- The peer opens streams with odd ids, rising. The host opens none.
- Window: 4 MiB per stream and direction, counting the bodies of types 3 and 4; a frame may go while any credit is left; credit is returned when half of it was consumed, so acknowledgements stay rare. Credit alone never starts the 30 ms pace below.
- At most 32 streams per channel. Body pieces are up to 256 KiB. A body over 25 MiB ends with reset `too_big`, checked on
  both sides; the length is refused up front when it is known. Files only: a WebSocket stream has no total limit.
- **Sending**: collect frames and send one relay message when 250 ms passed since the last one. For one second after the
  other side sent something, 30 ms instead. At once when nothing was sent in that time, when 256 KiB are waiting, and for a
  handshake. Both directions follow this.

The host serves a stream by opening a local connection to its own listener, as `network/relay.rs` does, with the peer's own
`Authorization`. Two exceptions. The path `/connect/session` is answered by the channel itself. Paths a remote client must
not reach through a relay today are refused here too, except one hop of the relay itself: `/relay/<member>/…` works when the
host has an open network session with that member, so one machine on Connect reaches the members that aren't. It never
starts a Connect channel of its own, and a second hop is refused. The relay checks its caller's token as always.

### What a client follows

One person's messages are scarce, and an agent at work writes several a second. On this route a client says which threads it
shows, and hears those in full and of all others what its lists show: rows, turns that start and end, requests for the user.

- `events.subscribe` takes `follow: ThreadId[]`, and `events.follow {subscription_id, threads}` → `{head_seq}` replaces it
  (feature `events.follow.v1`). A `threads.get` sent after it joins up with the events of a thread that is new in it. What
  lists show is decided in `ws_follow.rs`; a change nobody waits for is held for up to 2 s, or until something else goes.
- In the shared client the app calls `showThreads(ids)` on a machine, and `follows(id)` says whether a thread's events all
  arrive. A copy of a thread that isn't followed is behind, and is caught up from its cursor when it is opened.
- Direct routes, older daemons and apps that never call it hear everything, as before.
- A phone in the background closes its sockets.

Budgets, held by `services/connect/e2e/messages.test.mjs`: a turn out of sight costs at most 12 messages however long it
is, one on the screen one every 250 ms. After a message from the client the host is quick for a second (**Sending**), so each
tap during a reply costs about 30 more.

The listener sees such a request come from this machine, so what it gives only to local callers stays shut: the agents'
endpoints (`/native-tools`, `/mcp`), this machine's own app token and another machine's session grant. Until a peer was let
in, by `/connect/session` or with a device token that is valid, it reaches only `/connect/session…` and the identity check
(30 times a channel); everything else is `403 {"code":"not_admitted"}`, or `401` with a token that isn't valid. An unknown
peer gets the encrypted `unknown_peer` and then 4007; 4003 is for a removal only. A daemon that dials may send the header
`x-kybern-connect-head` with a WebSocket and is then told by a frame 2 how it was answered.

`POST /connect/session` `{"device_id","label"}` → `200 {"token","scopes","machine_id"}`. The token is an ordinary device
token with the scopes pairing gives, tied to the Connect device, listed under paired devices and revoked with it. While
approval is needed the answer is `202 {"waiting":true,"code":"1234"}` and the peer then asks `GET /connect/session/wait`,
which stays open until someone decides and answers like the `200` above, or `403 {"code":"refused"}`. If the channel ends
first, the peer starts again with `POST /connect/session`; the code stays the same for ten minutes. A daemon makes at most 32 codes in ten minutes: the service can put another key under
a waiting device's id, and could otherwise go on until the code is the one on the device.

## Who gets in

1. The peer is in the directory with that key. Otherwise `unknown_peer`.
2. Approval is off (the default) and it isn't `unconfirmed`, or it was approved on this machine's network before, or it is a
   member of the network, or message 1 carried the secret of a link this daemon made in the last five minutes and nobody
   used. Otherwise it waits. Whoever allows an `unconfirmed` one tells the service (`…/confirm`), so it is asked about once.
   Whoever allowed a computer to be added let it in here too.

The daemon enforces this, never the service. Approvals are network registers, like the revocation of a device, so one
approval counts for every member. The switch is one setting for all members.

**Removing** a device or machine: the service drops it and sends the new directory to every link; each daemon that sees an
entry disappear ends its channels and revokes its tokens through the register that exists, so members without Connect hear
it too. A daemon that was offline gets the directory before it gets any `open`.

## The link in the code

`<service>/c#1,<invite>,<secret>,<machine id>,<signing key, b64url>,<name, b64url>`, where the service is
`https://connect.usekybern.dev`. Short on purpose: every character makes the QR code finer. Everything secret is behind `#`,
which browsers don't send. Only the address names the service, because any web page can open a link. The service answers
`GET /c` with a page that opens the app or leads to its download, and `/.well-known/assetlinks.json` so that Android opens the app directly (the certificate of the
released APK). The page never reads what is behind `#`. `invite` is the service's, `secret` only the daemon's.

## Machines of one network

A member that signed in makes an invite for each online member that lists `connect.v1` and isn't on the account, and sends
it over the peer session: `peer.connect.offer {invite, service}`, sealed to that member's key. The member redeems it with its
own keys, unless Connect isn't allowed there or it is signed in to another account. A machine that left on purpose
(`connect.sign_out`) isn't offered again until someone signs in on it.

Machines on the account outside the network appear as machines that are not members. Connect never changes membership.

## Routes

`RouteKind::Connect` (`connect`), after `relay`. On the desktop the route is
`http://127.0.0.1:<port>/relay/<machine id>` of the local daemon, `via` the local machine; its relay uses the channel
of `connect/dial` when no session to the target is open, and `network.client_grant` mints through the channel. Both
are for the app on this machine alone: a phone uses its own sign-in, since removing it would not reach a token it got here.
On the phone the route's address is `connect://<machine id>` and the shared client opens the channel itself.

A direct route gets 500 ms before Connect is tried. A client on Connect keeps looking for a better route at the pace it does
today, and moves without losing its place.

## RPC

Feature `connect.v1`. Read needs `network:read`, everything else `network:admin`. Notification `connect.changed` carries
the whole `ConnectStatus`.

| Method | Params → result |
| --- | --- |
| `connect.status` | → `ConnectStatus` |
| `connect.sign_in` | `{by_link?}` → `ConnectSignIn`. Way `desktop`, or `link` with `by_link: true`. The status changes when it is done. One that is under way is answered again, or replaced when it goes the other way. |
| `connect.sign_in.answer` | `{account_id, yes}`: "Is this you?" for the account that was shown. Yes goes on, no ends it and adds nothing. |
| `connect.sign_in.cancel` | |
| `connect.sign_out` | This machine leaves the account. |
| `connect.invite` | → `{url, expires_at}`: the link above, for a QR code. |
| `connect.remove` | `{kind, id}` |
| `connect.decide` | `{device_id, allow, code?}` for anything in `waiting`. Send the `code` the person compared: if another one waits under that id by then, nothing is decided. |
| `connect.set` | `{require_approval?, allowed?}`. `allowed` is this machine's alone. |
| `connect.account.delete` | |

```ts
type ConnectStatus = {
  state: "off" | "signed_out" | "signing_in" | "connecting" | "online" | "stopped";   // off: not allowed on this machine
  account?: Account; sign_in?: ConnectSignIn;
  machines: { id, name, os, online, last_active_at, this_machine: boolean, member: boolean, unconfirmed?: true }[];
  devices: { id, name, os, last_active_at, added_at }[];
  waiting: { kind: "connect" | "join", device_id, name, os, code, asked_at }[];   // join: a computer that waits to be added
  joined?: { kind, id, name, at }[];      // new since a client last dismissed it, for "Pixel 9 signed in"; also one that got in and left
  require_approval: boolean; allowed: boolean;
  problem?: Problem;                      // the daemon's usual shape
}
type ConnectSignIn = { url: string; code: string; expires_at: string; by_link?: true;
  signed_in?: Account;                    // by link: ask "Signed in as @… Is this you?" and send connect.sign_in.answer
  allow?: { code: string; machines: string[] } }   // after the yes: one of these computers has to allow it, showing this code
```

**For the desktop.** Call `connect.sign_in {}`, open `url` in the browser of this computer, and wait for `connect.changed`: the
daemon takes the code itself. That needs the browser and the daemon on one computer, so an app that is at a daemon elsewhere
(`KYBERN_URL`) calls it with `{by_link: true}`, shows `signed_in` as a question, where Return is no answer, and `allow` as what to
wait for. `waiting` is one list and one card, the longest first: `connect` asks to use this computer ("Allow Pixel 9?"), `join` to be
added to the account ("Add build-server?"). Both are answered with `connect.decide` and the `code` that was shown.

**For the phone.** `ConnectClient.signIn(service)` → `{url, code, expiresAt, done, cancel}`; open `url`. Hand every address the
system opens the app with to `connect.returned(address)`: `"signed_in"`, or `"not_mine"` for anything that isn't the end of this
phone's own sign-in, which says and changes nothing. It rejects with a `ConnectError`; after `offline` the same address works again.
It also works when Android ended the app in between, as the sign-in is kept with the keys. The intent filter needs `https`, the
host `connect.usekybern.dev` and the paths `/c` and `/c/back`.

Problem kinds, subject `connect`: `connect_offline`, `file_too_big`, `connect_person_limit`, `connect_service_limit`
(both with when it starts again), `connect_relay_off`, `connect_too_many_machines`, `sign_in_expired`, `waiting_for_approval`,
`machine_key_changed`, `connect_removed`, and with the daemon's own words: not allowed, nobody answered, too many wait. Words come from `problems.ts`.

`access.tokens.list` says with `connect: {kind, id}` which entry of the account a paired device's token was given to. A name is no
proof of that, so clients match by name only tokens without it.

CLI: `kybern connect` (signs in by link, asks whether it is you, and waits to be allowed), `kybern connect --as <GitHub name>` (answers
that beforehand; another name ends it. Without a terminal it is needed), `kybern connect status | devices | allow <code> | remove <name> | sign-out`.

Settings: `connect: { allowed: true, require_approval: false }`. The account, keys' state and pins are in the store and the
secret store, never in `settings.json`.

## Where the service is

`https://connect.usekybern.dev`, built in, on the project's own domain so that it never has to change. `KYBERN_CONNECT_URL`
replaces it for tests and for people who run their own. A scanned link names its service, and a machine keeps the one it
signed in at.

## Tests

- **Main seam** (`services/connect/e2e`): the shared client's machine set, and the phone app's runtime, against real
  `kybernd` processes and the real service on `workerd`, with a pretend GitHub (`GITHUB_BASE_URL`).
- The service alone on `workerd`, with a clock the test sets. It includes the cost checks: an idle room leaves memory while
  its sockets are pinged, forwarding touches no storage, and the recorded stream stays within its messages.
- `fixtures/connect/`: handshakes and frames both languages must produce and read, beside the published Noise vectors.

No test sleeps or watches a clock, except the one that waits for a room to leave memory.
