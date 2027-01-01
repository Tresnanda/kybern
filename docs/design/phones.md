# Phones: simulators, emulators and phones on a cable

`crates/kybern-daemon/src/phones/`, `crates/kybern-daemon/src/orchestrator/phone_tools.rs`, `apps/gpuix/src/remote/`. The Phone
panel shows a phone of any of the person's machines beside a thread. The person uses it, and agents do with `kybern_phone_*`.
It follows T3 Code's device panel and runs the same programs underneath.

```text
web view ──(loopback relay, for another machine)──> daemon of the phone's machine ──loopback, a token──> Device Hub ──> phone
   pictures, state <──  /phone/<ticket>/stream, one WebSocket  ──> touches, keys, text, buttons, settings
agent ──kybern_phone_*──> its daemon ──peer.tool.call──> daemon of the phone's machine ──> agent-device ──> phone
                                                           └──the box's link──> daemon in an Android sandbox, or on a
                                                                                Mac for iPhones ──> its phone
```

## Who does what

- **Listing** asks Xcode (`xcrun simctl`), the Android SDK and `adb`, and reads their files (`sdk.rs`). It needs no helper, so
  phones that never ran are listed before anything is installed. An answer is what was last seen, and a slow tool never holds it
  up. Each machine answers for itself: the app asks all of them at once, and one that is slow or away is a line in the picker.
- **The helpers** (`install.rs`, `helpers.json`) are Expo's Device Hub 0.26.1 with serve-sim and serve-emu, Callstack's
  agent-device 0.22.0, the scrcpy server the hub brings, and Node.js where there is none of 22.12 or later. They are fetched when
  somebody has phones open (`phones.list { open: true }`) or an agent opens one, never before. Each file has an exact version and a
  SHA-512 in Kybern, and no package script runs. `scripts/phones/pin.mjs` writes the list. On disk it is about 90 MB.
- **The hub** (`hub.rs`) is one process for all phones of a machine. It listens on loopback and wants a token that only this daemon
  has. It starts with the first phone that is shown or used and ends 60 seconds after the last. One that a crashed daemon left is
  ended at the next start (macOS and Linux).
- **A ticket** (`phones.screen.open`) is for one phone and its `/stream`, and `phones.screen.control` lets it touch. It is revoked
  with the device, as the other tickets are.

## A picture, and what is done on it

`stream.rs` speaks as a sandbox's screen does (`docs/design/sandboxes.md`, "The screen"), so the page, the decoder and the rules
about a slow viewer are the same. Two things are added: a `STILL` message (a JPEG) for what the page can't decode, and text
messages for a phone's buttons and settings. An iPhone sends High-profile H.264, which the decoder for Linux doesn't read, so there
it gets stills.

- **Everything a person does goes in one line** (`steer.rs`), in the order it was done. serve-emu opens its socket before it
  listens, so the first message of a connection asks whether it does; without that the first tap was lost.
- **Text.** Plain characters are keys. Anything else, accents and other scripts and long text, is pasted, which works with every
  keyboard layout. On Android that and shortcuts with Ctrl go by scrcpy's own protocol (`scrcpy.rs`), started when it is needed.

## Who has the phone

`screen::line` and `screen::control`, the same code as for a sandbox's screen. One agent at a time. A person's touch counts at once
when no agent has the phone. While one has it, they press Take control, and the agent waits until Hand back. What an agent saw
before that is out of date, so it is told that a person used the phone meanwhile, and an old `@ref` is refused.

## Agents

Four tools: `kybern_phone_list`, `_open`, `_use`, `_close`. They are offered unless the person said no, wherever one of their machines can
have a phone or a sandbox can bring one. `_use` takes agent-device commands.
`commands.rs` has the list of those that are allowed; agent-device can also read files and start programs of its machine, so
anything else is refused, and Kybern itself says which phone it is. Long commands run on, and a call only waits for them.
agent-device keeps a process of its own. Kybern ends it after 10 minutes without an agent, when nobody looks at a phone: ending it
closes the app it had open.

- **The switch** (`phones.agents`) is one answer for the whole network. Without an answer it is off. See "Before there is an answer".
- **A phone on a cable** is a person's own. An agent asks before it uses one, once a chat and in every permission mode, Full
  access too. An agent in a sandbox or on another machine doesn't see it.
- **An agent in a sandbox** reaches the phones of the person's machines only with the switch on, through its home machine.
- **The phone of an Android sandbox** is used from chats outside it too, on its home machine and on others (`phones/boxes.rs`). See
  below.
- **localhost.** The page an agent opens may be served where the agent is: another machine, or a sandbox. The port goes through
  Kybern's forwarding to the phone's machine, and from there to the phone. An app file goes the same way.
- **Released.** A phone that an agent started is turned off when its thread is archived or goes to Done, or 30 minutes after an
  agent of another machine was last heard of. One that the person started, or uses, stays on.

## Before there is an answer

`orchestrator/phone_permission.rs`. The panel asks "Let agents use phones?" below the first phone somebody looks at. An agent that wants a
phone first brings up the same question as a card in its chat, in every permission mode. Each tool asks before it does anything, listing
too, so nothing about phones is told before the yes. Whoever answers first answers for both places: `phones::run` closes the cards, and the
panel reads `agents` of `phones.list`. A card that closes because the turn ended is no answer. After a no the tools aren't offered any more.
A call waits for an answer for 50 seconds and then says to call again right away (`agent::CALL_AGAIN`), on every card about phones.

- **Other machines.** One that can have phones, or keeps a sandbox with one, and has no answer says `phones.ask.v1` in its presence. An older
  Kybern doesn't know the word and goes on as before: to it that machine has no phones for agents. `phones.agents.v1` still comes only after
  the yes. The answer goes to every machine as a shared setting, and a machine that asks later gets it from any other one that has it, with
  the time at which it was given (`settings_share::pass_on`). Each machine holds to its own copy, so a phone's machine refuses until the
  answer is there.
- **An agent in a sandbox with a phone of its own** lists that one without a question. Opening `home/phones` asks for the others.

## A new phone

`orchestrator/phone_sandboxes.rs`. `kybern_phone_list` also has `can_add`: one entry for each connected service and system that brings a
phone (`SandboxSystem::phone`), such as `new:instabox:android`. And `missing`: what each machine lacks (`PhoneNeed`), in words that the agent
can pass on.

- **Opening an entry asks the person**, always: with Full access, and where the project allows sandboxes for agents too, because nobody asked
  for a sandbox. The card names the service and the price of the smallest size that the system runs on. The yes is for that one sandbox and
  this chat: opening and waking it later asks nothing more.
- **Limits** are those of all sandboxes that agents make: how many, how large, the month's spending, and whether the project lets agents use
  sandboxes at all. They are looked at before the person is asked and again before it is made.
- **One for each chat**, service and system. The box notes the thread (`sandbox/ahead.rs`, `phone_for`), so a second call waits for the first
  one's sandbox. A call lasts 48 seconds and then says to call again. With one phone in it the call goes on and opens that; with several it
  says which there are.
- **Nothing of the project goes there**, no env files and no setup steps. A thread that joins it later brings all that itself. It sleeps
  after 5 minutes without use and is deleted after 14 days, as every sandbox made ahead. Until then it counts for the limits.
- **An agent in a sandbox** asks in the same way. Its home machine shows the card and makes the sandbox, and this is the one other sandbox
  whose phone such an agent may use, besides the iPhones of its project.
- **A Mac with iPhones** costs the most, so there a yes is for one start. Once it stopped, opening its phone is waking a sandbox, and the
  rules below ask about that. One that didn't start is only tried again by the person: an agent would do it as often as it calls.

## Agents outside an Android sandbox

An agent of an ordinary chat lists the sandbox's phone as `box:<id>`, from another machine as `fedora/box:<id>`, with the sandbox's name
as its `machine`. The home machine decides and the box does the rest: it runs the same `phones::agent` with the same line, so turns,
Take control, the fingertip and "the user used the phone" are those of its own agents.

- **Who may.** The switch for phones, and then: sandboxes are on, the sandbox is the chat's own project's, and the project doesn't keep
  agents from sandboxes. Where the project says "ask", and in the mode that asks before everything, a card asks whether this chat may use
  phones in sandboxes, and names what waking costs. A yes is for the chat, for good: it is read from the chat's answered cards
  (`approvals_allowed`). A no is for the turn. It isn't the card for agents that work in sandboxes, and doesn't answer that. A chat of another machine belongs to the project here
  with the same repository. An agent in a sandbox gets the phone of another one only when that was made for its chat, or is an
  iPhone of its project.
- **Waking.** Listing wakes nothing and says that the sandbox sleeps. `_open` wakes it under those rules, and not at the monthly limit.
  `_use` never does.
- **Staying awake.** Each call counts for the sandbox as the end of a turn does, so it rests 5 minutes after the last one
  (`boxes::is_used`). Meanwhile the box tells its service that it is busy (`sandbox/probe.rs`). Both go by the clock: an agent that is gone
  says nothing more. The box lets go of it after a minute, as of every agent from elsewhere.
- **An app file** goes up as the files of a project do (`/box/uploads`), and is removed after 10 minutes.
- **localhost.** The box can't reach its home, and that stays so. Home opens a few sockets to the box (`/box/phone/ports/<door>`), and the
  box listens on a loopback port of its own; each connection of the phone takes one socket, which home joins to the port that the
  agent named. The box never says which port, Kybern's own ports are refused, and everything ends when the agent closes the phone, after
  10 minutes without it, or with the connection. While it lasts, other programs in the box reach that one port too.

## An iPhone in a sandbox

For a person without a Mac at hand: "Add a phone", "iPhone in a sandbox…", a price, and the simulator stands beside the chat. Under it
is a Mac at the sandbox service (`sandbox/phone_host.rs`, system `iphone`), which is there for its phones and for nothing else. No chat
works on it, nothing of the project, a person or an agent is copied there, and nothing on it is saved.

- **Its phones** are `box:<id>:<the Mac's own id>`, each a row under the sandbox's name. Before the Mac ran once nobody knows them, so
  `box:<id>` stands for all. What it said last is kept (`data.phones`), so they are listed while it is off.
- **The same path** as the phone of an Android sandbox: its daemon is the box's, asked over the link that goes out from home. Pictures,
  Take control, an agent's commands, `localhost` and app files go that way, and nothing is opened to the internet.
- **Agents** of its project use it by the rules above, those in a Linux sandbox too: what they ask goes sandbox, home, Mac, and a page or
  an app file of theirs goes the same way.
- **It costs $1.20 an hour**, so the rest is about when it runs:

| What happens | The Mac stops | Who stops it |
| --- | --- | --- |
| Nobody looks at a phone any more | after 3 minutes | home |
| A phone is open and nobody touched it | after 30 minutes | home |
| An agent's turn goes on without a call | 10 minutes after its last call | home |
| An agent's turn ended | 3 minutes after its last call | home |
| Its last phone is turned off, or the sandbox is deleted | at once | home |
| The monthly limit is spent | at the next look, within half a minute | home |
| It isn't ready after 20 minutes | then | home |
| Home is gone: closed, asleep, crashed, offline | at most 11 minutes after home last asked for it | the service |

  The app ends a picture up to a minute after it was last seen, so 3 minutes are enough to look at the chat and come back; a start takes
  about as long. 30 minutes leave room to read code beside a phone. An agent builds for minutes between two calls.
- **Starting.** A person's Start, or an agent's `kybern_phone_open`. Listing, looking, picking it in the menu and a restart of Kybern
  never do. A start that failed is not tried again by itself.

## When a machine lacks something

`PhoneNeed` has the causes: no Xcode, an Xcode that was never opened, no iOS, no Android SDK, an SDK without a virtual phone.
`phones.fix` does what fixes it, on the machine that lacks it: opens the App Store or Xcode, downloads iOS, opens Android Studio.

## Older versions

`phones.v1` in `daemon.info.features` says a daemon knows phones, `phones.agents.v1` in the presence of a member that agents may use
its phones, `phones.ask.v1` that nobody has said so yet. Clients that don't know the two cards show them as plain approvals, and their yes and
no count the same. A Mac with an older Kybern is a line in the picker that says it needs an update.

## Testing

- `phones/pretend.rs` is a Mac for tests: `xcrun`, the hub with a picture, and agent-device. Its answers have the shapes of the
  real ones, read from their source. `network/` tests use it on a second machine, `sandbox/phone_tests.rs` in a box, and
  `sandbox/phone_host_tests.rs` as a Mac of a service.
- Nothing in CI starts a real phone. `KYBERN_PHONES_XCRUN` names another `xcrun`.
- `bun src/remote/remote.shots.ts` shows every state on a fixture. `scripts/phones/try-on-mac.sh` starts an app and a daemon of
  their own for a check on a real Mac.

## Checking on a Mac

`scripts/phones/try-on-mac.sh` from the checkout. It needs Xcode with an iOS runtime, pnpm, Bun and Rust. The simulators are the
Mac's own. Each line says what has to happen; anything else is a finding, with the log that the script names at the end.

Done on 2027-01-02 on a rented Mac (macOS 26.6.2, Xcode 27.0, iOS 27.0, an iPhone 18 Pro): lines 1 to 5, 7 and 8, and floating. An
agent's first command took under a minute with the building of the runner. Not done there: an iPad, text size and the other settings
of the menu, an installed app, and lines 10 to 13. What serve-sim 0.14.6 wants, found there:

- Of two `start` requests for one simulator at a time it refuses one. `Hub::attach` has them take turns.
- It keeps its way to a simulator that is turned off by anything else, and touches go nowhere once that is on again. `Hub::forget`.
- The `requestId` of a paste is a whole number.
- `simctl io … screenshot -` of Xcode 27 writes a file named `-`, and `simctl` says "Booted" long before the phone shows anything.

What the pinned versions say of Xcode 27 and iOS 27, read in their source on 2027-01-01:

- **serve-sim 0.14.6** (in Device Hub 0.26.1) "supports Xcode 26 and Xcode 27" (its LLP 0014). The npm build is tested on iOS 27.0
  with Xcode 27.1 on macOS 26.6. It finds SimulatorKit at Xcode 27's new place, and has two fixes for iOS 27 (its changelog, 0.10.3).
  It needs Apple silicon. Nobody states a test on macOS 27 as the host.
- **agent-device 0.22.0** was measured by its authors on iOS 27.0 with Xcode 27.1 and has fixes for iOS 27's toolbars. Its ready-made
  runner fits Xcode 27.1 (27A9275) alone and is checked only against its own release, so Kybern never takes it: the first command
  on a simulator builds the runner from the package, which takes minutes, and later ones use that build.
- An Xcode that macOS finds too old can't run the runner, and agent-device then says `simulator_service_hub_unavailable`. Xcode 27.0 on
  macOS 27.2 is a pair that neither project says it tested. If line 7 fails with that word, looking and touching by hand still work,
  and a newer Xcode fixes it. That failure isn't Kybern's.
- Apps built with the iOS 27 SDK have to adopt the scene lifecycle, or iOS 27 stops them as they open. That is the app's fault.
- Node.js 22.12 or later of the Mac is used, so 24.22.1 is, and none is fetched.

1. Open the Phone panel of a new thread. "Setting up phones" shows once, under a minute, then a simulator. `ps aux | grep
   expo-device-hub` shows one process, and `lsof -nP -iTCP -sTCP:LISTEN | grep node` only addresses of 127.0.0.1.
2. The picker lists every simulator of `xcrun simctl list devices available`, iPads and those that never ran too. Start one that is
   off; its first start takes longer. Try an iPhone, and an iPad if there is one.
3. Tap, scroll with the trackpad, type `hello é ñ 日本 @`, paste with Cmd+V, copy on the phone and paste on the Mac.
4. Home, Rotate twice, the camera button: the picture lands in the message.
5. The menu: Dark mode, each Text size, Increase contrast, Reduce motion, a Location, Permissions with an app in front, Send a test
   notification. Each shows on the phone, and the menu says so when it is opened again.
6. Float over the chat, drag it, back to the panel, Open as a tab. The picture goes on in each.
7. Answer "Let agents use phones?" with Allow. In a thread with Full access: `Open http://localhost:5180 on an iPhone, add the tote
   and the mug, and tell me what is wrong.` The first command builds a runner, which takes minutes. The agent finds that the prices
   are joined as text. Its finger shows where it taps.
8. While it works: Take control, tap something, Hand back. The agent waits, then says or sees that the phone changed.
9. Ask it to install an app built for the simulator (`.app` or `.apk`) and to open it.
10. Close the window of the panel and wait 70 seconds: `expo-device-hub` is gone. 11 minutes later `agent-device` is gone too.
11. With a phone on a cable: an iPhone isn't listed. An Android phone is, and an agent asks before it uses it, in Full access too.
12. Archive the thread: a simulator that the agent started turns off, one that you started stays on.
13. Without Xcode's license, or with no iOS runtime, if a Mac like that is at hand: the panel names it, and its button fixes it.
14. Turn "Let agents use phones" into no answer again (stop the app's daemon, remove `phones` from its `settings.json`). Ask an agent to
    `QA this on the iPhone simulator`: the card "Let agents use phones?" comes up in the chat. Open the Phone panel: it asks the same. Allow in
    one place, and the question goes in both. The agent goes on without another message.
15. The same from a computer without a Mac's tools, with the Mac in the network: the card is on that computer, and the Mac's simulator opens.
16. With instabox connected: `Test this on Android in a new sandbox.` The card "Start an Android phone in a sandbox?" has the price. Start it:
    the phone floats beside the chat while it comes up, and the agent goes on by itself. Ask for it again: no second card, no second sandbox.
17. With an Android sandbox of the project that sleeps, and agents set to ask: in a new chat, `Look at the app on the sandbox's phone.` The card
    "Let this chat use phones in sandboxes?" names the price. Wait a minute before you allow it: the agent waits, and doesn't sleep in a
    shell. Let it close the phone, and ask for another look: no card.
