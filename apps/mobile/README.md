# Kybern mobile

A fresh Expo client for the Kybern daemon, with an Ink palette, platform-aware navigation,
light/dark appearance, SF Symbols, responsive text, touch feedback, and motion that
respects Reduce Motion. The computer runs the agents; the phone controls their work.

UI is built from the design system in `src/ui/`; read
[docs/design-system.md](docs/design-system.md) before adding or changing a screen.
In development, `exp://<host>:<port>/--/dev-kit` opens a gallery of every primitive.

## Run

Requires Node, pnpm 11.25.0, and Xcode for iOS or Android Studio for Android.
Dependencies are exact-pinned. The default start command targets a development build.

```sh
cd apps/mobile
pnpm install --frozen-lockfile
pnpm ios
# Later, with the development app installed:
pnpm start --lan
```

For Expo Go, install a version that supports SDK 58, then run `pnpm start:go --lan`
and scan its QR code. The normal `pnpm start` QR opens the Kybern development app.
Expo Go does not list this app automatically; EAS registration does not publish it
there. Config plugins and the Kybern URL scheme require a development build.

For a standalone simulator build without Metro:

```sh
pnpm exec expo run:ios --configuration Release --device
```

Connect using a pairing invitation from the desktop (Settings → Machines → Add phone → Add without GitHub) or an access
token. `kybern://pair?...` invitations fill the connection sheet. Pairing credentials are saved in device secure storage as soon as the invitation
is redeemed, so a failed live connection can be retried from Settings → Machines.
Every live connection verifies the daemon identity before exposing its data.
Manually entered access tokens are verified before saving.
A physical phone needs a reachable computer address (for example, its Tailscale
address); `127.0.0.1` works only when the simulator and daemon share a Mac.
The computer must stay awake and reachable. Do not expose the daemon publicly.

For isolated development from the repository root:

```sh
cargo build -p kybern-daemon -p kybern-cli
./target/debug/kybernd --data-dir /tmp/kybern-mobile-dev --port 4199
# In another terminal:
./target/debug/kybern --data-dir /tmp/kybern-mobile-dev pair --address http://127.0.0.1:4199
```

To pair a real device you cannot tap (for example an iPad driven over
`xcrun devicectl`), open the invitation in Expo Go with `autoconnect=1`; in
development builds it pairs without the Connect tap:

```sh
xcrun devicectl device process launch --device <udid> --terminate-existing \
  --payload-url "exp://<lan-ip>:<metro-port>/--/pair?<invitation query>&autoconnect=1" host.exp.Exponent
xcrun devicectl device capture screenshot --device <udid> --destination shot.png
```

## Machines

One pairing reaches every machine on the user's network. The phone is a client, never
a member: the computer it is paired with is its **primary** (the one `runtime.ts`
holds the socket, event subscription and notes/tasks for), and every other machine is
connected by the shared `MachineSet` (`packages/kybern-client/src/machines.ts`) through
`src/machines/hub.ts`. The set verifies a member's Ed25519 identity document
(`src/machines/proof.ts`, `@noble/curves`) before any token is sent, mints this device's
token for each other member through `network.client_grant`, follows the network, and keeps
each machine's last lists for "Offline · last seen".

- Storage: records in SecureStore `kybern.ink.machines`, one token per machine in
  `kybern.ink.token.<id>`, the machine the phone is at in `kybern.ink.active`, and the
  bounded list cache in `kybern-machine-cache.json`; notes, tasks and each machine's agents and models in `kybern-list-cache.json`
  and opened transcripts in `kybern-transcripts.db`. The first start after the update
  migrates `kybern.ink.environments` (tokens move out of the JSON, the old item is deleted).
- Lists: with two or more machines Home, Threads and the iPad sidebar read the merged
  lists (`state/machineLists.ts`, `state/useLists.ts`); a thread on a machine other than the
  one the phone is paired with names it in its second line ("Claude Code · SatyaMas"), an
  offline machine's threads are greyed,
  and the "All machines" filter lives in the Home title and the Threads menu. With one
  machine nothing changes.
- Requests: `rpc()` and `mutate()` route by `thread_id`/`project_id` to the machine that
  owns it (or by an explicit machine id); a write refreshes the machine it went to.
- Every thread uses its own machine: approvals, terminals, Changes/Files, held messages and
  the live view go to the thread's machine (`threadMachine`, `respondApproval` in `runtime.ts`),
  and its connection (`useThreadConnection`) drives the thread's loading, composer and
  reconnect banner, which names that machine; its queued prompts come from that machine.
  Spaces, notes and tasks go through the network client (`networkClient`): the paired
  computer while it answers, else the nearest member. Notes and tasks list every machine's
  items (`machine: "all"`) and each is written on the machine that holds it
  (`state/federated.ts`). An away machine's threads, projects, notes and tasks show from the
  phone's copies, read-only. A fresh connection's empty lists never replace the
  cached ones before its first refresh (`MachineHub.primaryListsReady`).
- Instant loading (#248): opened transcripts are kept on the phone in SQLite
  (`state/transcriptDisk.ts`, expo-sqlite, 64 threads / 64 MB) and shown at once, then resumed
  from their cursor; lists of every machine (one machine included) and the last notes and
  tasks (`state/listCache.ts`) show before the first refresh; the thread list loads by cursor;
  the top rows of a list prefetch their first page. Removing a machine deletes its copies;
  removing the last one deletes all of them. See `perf/instant-load-2026-11.md`.
  Every screen paints from these copies on its first frame (`perf/first-paint-2026-12.md`): a saved transcript is
  read synchronously before the thread screen's first render, lists are read beside the event subscription, threads
  waiting on you, running and last opened are caught up at launch and on return, a row starts its thread when a finger
  touches it, and pin and archive show before the machine answers.
- Screen: Settings → Machines (`app/machines.tsx`): status, Pause, Remove (forget on this
  phone, remove from the network, lost or stolen), Found on your tailnet · Add, Add by code.

## Kybern Connect

The way to a machine that no address reaches. The contract is [docs/design/connect.md](../../docs/design/connect.md); the
channel, the service's calls and the route are in `packages/kybern-client/src/connect`, without dependencies. The phone adds:

- `src/machines/connectCrypto.ts`: the primitives, on `@noble`. `connectStorage.ts`: the keys in SecureStore
  (`kybern.ink.connect.keys`, this device only), the account and its directory in `kybern-connect.json`.
- `phoneConnect()` in `state/runtime.ts` is the one client; the machine set has it as its last route. Its sockets close
  when the app goes to the background.
- `state/connectAccount.ts` is what screens call: the sign-in with its steps (`useSignIn`), the scanned or opened link
  (`handConnectLink`, `joinByLink`) and the account's directory. `connectStatus.ts` follows what each computer says
  (`connect.status`): devices that wait, devices that just signed in, the approval switch. `connectBlock.ts` is why a
  machine doesn't let this phone in, as a problem with its button.
- Screens: `features/connect`. `firstScreenModel.ts` decides what stands in Home's place while no computer lets the phone
  in; `Stage.tsx` is the page they share, on waves drawn by `scripts/connect-waves.py`. `/sign-in`, `/c` and `/back` use it too.
  Settings → Kybern Connect is `features/settings/Connect.tsx`, and `ConnectCards.tsx` has the cards on Home.
- `https://connect.usekybern.dev/c#…` opens the app (an intent filter in `app.json`, so a native build). What is behind
  `#` is secret: `app/+native-intent.ts` keeps it in memory and sends the router to `/c` without it.
- After GitHub the browser opens the app with `…/c/back?…`, which goes the same way to `/back` (`app/back.tsx`).
  `state/connectReturn.ts` gives it to `phoneConnect().returned` and says what came of it. Anybody can send such a link, so
  one that isn't this phone's own changes nothing. Android starts an app it ended with the link of the last time: which
  ones had their answer is in `kybern-connect-returns.json`. `plugins/withAndroidLateLink.js` keeps the link that brings such an
  app back, which Expo drops. A new sign-in from `/back` goes on in that page: the browser opens at once, and a change of
  pages would stand still behind it and go on when the app is back.
- To try the link without the released certificate: `adb shell pm set-app-links --package dev.kybern.mobile 1
  connect.usekybern.dev`. Without it the browser stays on its page, whose button opens the app.
- Live previews and live visuals need an address, which Connect has none of: `useOverConnect` tells a screen to say so.
- `EXPO_PUBLIC_KYBERN_CONNECT_URL` names another service for a build, as `KYBERN_CONNECT_URL` does for the daemon. To try
  it on an emulator: `node services/connect/local/serve.mjs`, `adb reverse tcp:8787 tcp:8787`, and the same for the port
  of the pretend GitHub that it prints.
- A computer on the account is dialed by the machine set, also when it is the one the phone is at
  (`src/machines/setPrimary.ts`), so it moves between its address and Connect by itself.
- Requests over Connect have a `connect://<machine>/…` address. Only `client.fetch` and `loadToFile`
  (`state/assetFile.ts`) know it: show a machine's picture with `AuthedImage`, never with a plain `Image`.
- Every message counts against a daily allowance. Don't poll, and tell the machine what is on screen (`followShown` in
  `state/runtime.ts`): it sends those threads in full and of the others what lists show.

`pnpm test:e2e` in `services/connect` runs the machine set and this app's runtime against real daemons and the real service.

## Workflows

- Start, search, pin, archive, and resume conversations across every machine in your network (see Machines).
- Choose projects, agents/accounts, models, effort, permissions, branches, and worktrees.
- Stream replies, reasoning, tool output, images, code, and Markdown tables.
- Attach files, mention project files, skills, and installed plugins, queue follow-ups, and interrupt turns.
- Answer approvals, provider questions, connector permissions, and structured forms.
- Browse/search project files; inspect workspace diffs; commit or create draft pull requests.
- Use a real terminal with tabs, replay, resize, direct input, and keyboard shortcuts.
- Inspect background tasks, stop/background supported tasks, compact/release sessions,
  hand off conversations, and restore checkpoints.
- View provider commands, context capacity, and reported quota limits.
- Manage projects, usage, computer defaults, agent configuration, resource limits,
  updates, Tailscale exposure, and paired devices.

The **Files** browser uses the daemon’s project-root file API, matching desktop;
**Changes** and **Terminal** operate in the thread’s worktree when present.
Provider capabilities and installed tools determine which actions are available.
Handoff starts a new agent conversation from the source transcript in the project;
it does not transfer a running agent process or an uncommitted worktree.

The model sheet (tap the model pill in the composer) lists each agent account on
a rail beside its models; choosing a model switches the agent, account and model
together. Star a model to keep it under **Favourites** on this phone. The bar at
the bottom sets fast mode and reasoning effort. The sheet accepts custom IDs as
well as discovered models: type the exact ID in **Search models**, then choose
**Use “…”**. The same sheet is used in thread setup and handoff. The composer's
shield opens the permission choice and its context ring opens usage. Selected custom IDs remain visible
even when the agent's catalog does not list them. Kybern sends the ID unchanged;
the connected harness determines which models are available to its account.

## Connectors and artifacts

Choose **Connectors and plugins** from a conversation’s menu, or **Manage
connectors and plugins** from the capability picker. The selected computer owns
the provider catalog and credentials. Claude sign-in opens its existing terminal;
use the sign-in link and paste the redirect URL when prompted. Codex connector
setup opens the provider’s browser page. Provider installation restrictions and
plugin scopes are preserved.

That page is **Settings → Tools**. When the computer runs the MCP gateway
(`mcp.gateway.v1`, switched on), it first lists the gateway's servers with their
status (`src/features/settings/McpServers.tsx`, words in `src/state/mcpServers.ts`).
The phone only shows them: servers are added, switched and signed in to on the
computer, so a server that needs a sign-in reads "Sign in on <machine>", and a
thread's Sign in card is a line naming that computer.

Choose **Artifacts** from the conversation menu to preview a generated file,
request Claude publication, or reopen/republish a native publication. The HTML/SVG
WebView receives only a short-lived preview URL and no daemon credentials.
Source/preview switching retains the same document and interactive state.
Local HTML/SVG previews block network access; live connectors, sharing, and
version history belong to the hosted Claude page opened by **Share and versions**.
Kybern supplies local previews, not Claude’s hosted Artifact tool. The publishing
action asks the agent to check its actual tools first; it must not promise a
future turn will load a missing tool. Existing successful publication receipts
still appear here. Requests run as regular Claude turns, with approvals visible
in the conversation. These controls require a daemon with the integrations/artifacts
RPCs; an older daemon reports an unsupported-method error.

## Interactive replies (Kybern UI)

A ```` ```ui ```` fence in a reply is drawn with native views (`src/kui`); its code runs in the QuickJS sandbox module
(`modules/kybern-ui-sandbox`), never in Hermes. The catalog, session, limits and copy rules are shared with the desktop
(`packages/kybern-client/src/ui`).

- `UiBlock.tsx` owns a fence's session, `host.ts` is what a block may do (reply, open, copy) and `replies.ts` reads its
  answers from the conversation, so an answered block reads as answered after a restart and on another device.
  A choice whose answer could not be sent opens again.
- A question asked with a block (`kybern_ask_user` with `ui`) waits in the transcript, in place of the call that asked.
  `AskBlock.tsx` draws it with one quiet line under it: who waits, the countdown, **Skip**. A control that replies answers
  it, and so do words typed in the composer; with an attachment they go as a message. `questionModel.ts` holds the rules,
  `questions.ts` the state: one answer at a time, open again when it could not be sent, a message once nobody waits.
  `features/WaitingQuestion.tsx` runs the block from the moment the question arrives, wherever the reader is, and puts a
  small card with **Show** above the composer while the block is out of sight. The plain question card stands in when the
  block can't be drawn or draws nothing within 4 seconds, and beside a block with nothing to answer with. Activity always
  shows the plain card. To raise one by hand, run a scratch daemon with `apps/gpuix/src/ui/ask.agent.ts` as its Claude
  Code (`providers.claude-code.binary`) and send `ask libraries`; `ask.questions.ts` lists the others.
- The success tap comes when the computer has taken an answer, not at the touch.
- `render/` draws the nodes. Layout is decided before the first frame from estimated text widths (`metrics.ts`); nothing
  measures itself and then jumps. One surface at a time: rows, choices and disclosures share `GroupSurface`, which is
  flat inside a card.
- Gestures (`gesture.ts`) follow the finger on the UI thread and never wait for the block. A drag starts after 6 points
  sideways and gives way after 10 up or down; a second finger never moves a value. Each control shows the reader's value
  until the block has answered the last change (`optimistic.ts`, `settle.ts`), then the block's stands.
- Motion: parts fade in only while a reply streams. A chart's marker travels only when the block moves it. Only a step
  crossed, a segment changed and a reply sent use haptics.
- `kybern://dev-ui` (development builds) is the gallery: `?fixture=<name>` for one block, `&bare=1` without the header,
  `&stream=1` streamed in, `&w=320` at a width. `src/kui/devBlocks.ts` adds the stress cases. `?sheet=<url>` draws a contact
  sheet from a JSON file served by any local server: several blocks or widths beside each other (`app/dev-ui.tsx`).
- Layout is decided before the first frame from Inter's own letter widths (`render/metrics.ts`, `chartModel.ts`,
  `drawingFit.ts`), in this order: side by side, closer, a card's icon above its words, fewer columns, rows. A word never
  breaks and choosing a card moves nothing; `tests/kui.test.mjs` holds the rules.

## Notes

**Notes** opens from the Threads screen, the iPad sidebar, the home header, and a
project's page. Notes belong to the connected computer and sync with the desktop.
The list groups them as Pinned, Global (on that computer), one section per
project (project notes, then a collapsed **Thread notes** group), Chats, and
Recently deleted, which keeps a note for 30 days. Search matches titles and
previews at once and note text through the computer. Long-press a note to pin,
move, copy or share it as Markdown, or delete it; **Undo** appears after a delete.

A note opens as formatted Markdown. **Edit** switches to the Markdown text and
a title field; **Done** returns. Changes save about 600 ms after typing stops and
when you leave the screen or the app. If another device saved first, a banner
offers **Keep mine** or **Load theirs**; your text stays on the phone until you
choose, and unsaved drafts survive leaving a note while the app is open. A new
note is created on the first save, so abandoned ones never appear.

A conversation's note stays in the environment menu → **Notes**, using the same
editor. Its title is the thread's title. Notes are not appended to prompts
automatically; agents read them only through the Kybern thread-context tool.
Notes need a computer running a Kybern with `notes.*` methods; an older one shows
an update prompt.

## Tasks

**Tasks** (routes `todo`, `todo-item`, `todo-send`) opens from the home header,
the Threads screen, the iPad sidebar, and a project's page (filtered to that
project). It lists the computer's tasks (`tasks.items.*`) grouped by status:
Running, Needs review, To do, Inbox, then Done and Canceled collapsed. A row shows
the status glyph, title, priority, key (ADE-14), and what its run is doing, its
diff, or its project. The field at the top adds a task to Inbox in the selected
project, or Global. Long-press a row to mark it done, change status or priority,
send it, or delete it with **Undo**. Status, priority and checklist changes show
at once and roll back if the computer refuses them; run-owned statuses (Running,
Needs review) follow `tasks.items.changed`.

A task opens with its properties, description (Markdown, edited as plain text
with **Edit**), acceptance criteria you can tick, linked notes, runs, and a
follow-up field that sends into the latest run or saves context for the next one.
**Send to agent** opens a sheet with the project's last agent and model (else the
computer's defaults), a new worktree for git projects, a project choice for
Global tasks, linked notes as context, and an editable prompt. **Start** runs in
the background; **Start and open** opens the run. A `kybern://task/<id>` link in a
note renders as the task's live glyph and key. The thread screen's runtime work
list is titled **Agents & processes** to keep it apart from Tasks.

## Schedules

**Settings → Schedules** (routes `schedules`, `schedule`, `schedule-agent`,
`schedule-time`) lists every connected computer's schedules (`schedules.*`) under
the computer that keeps them; the phone is a client, so there is no "this
computer". A project filter appears when schedules span projects. A row says the
timing in words, then **Next …** or **Paused**, and a failed last run says why.
A computer that is away keeps its last list, marked unavailable. Its menu is
**Edit**, **Open thread**, **Pause** or **Resume**, **Run now**, **Delete**.

The editor has the desktop's fields: name, prompt, **Runs on**, project, agent
(account, model, effort), **When** (days, every few hours, once; cron under **More
options**), time zone, each run, if it can't run, permissions. Next runs come from
`schedules.preview`, and **Move to <computer>** appears when the desktop offers
it. Time and date use the JavaScript `Wheel`, so no native module is involved and
Schedules ship in an OTA update. The editor opens prefilled from a `draft` route
param (`parseDraftParam`), the hook for a later "Open in editor". Pure rules are
in `src/state/schedulesModel.ts`, `scheduleTime.ts` and, shared with the desktop,
`packages/kybern-client/src/schedule*.ts`. Schedules need a daemon with the
`schedules.*` methods.

## Threads in a sandbox

A thread can run in a sandbox at a service (`Thread.sandbox`,
[docs/design/sandboxes.md](../../docs/design/sandboxes.md)). Setting services up
and starting a sandbox stay on the desktop. The phone shows where such a thread
runs, takes replies (a reply wakes it), answers what the sandbox asks, and has "Sleep
now" and "Delete" in the thread menu. When its sign-in was chosen on the
desktop, the model sheet names it under the agent. `src/state/sandbox.ts` holds the
rules and words (pure, tested), `src/features/Sandbox.tsx` the calls,
`SandboxPanel.tsx` what it asks. Env files, setup steps, the monthly limit and
whether a project's agents may use sandboxes are questions on a panel the composer
grows into, one at a time; so is a sandbox that failed ("Try again", "Run on" its
computer) or vanished ("Reply", "Run on"). Connecting a service again is said, never
a button. The panel can be put away: a line above the composer keeps it, and the
draft was never gone. The Activity page has the same questions as cards. Agents that
work in sandboxes are one line at the end of the conversation that started them, and
one card per sandbox in the Agents sheet, with the price and "Stop all" in its header
(`SandboxAgents.tsx`). An agent's pull request is a card in the conversation
(`SandboxAgentCards.tsx`).
Settings → Usage has what sandboxes cost this month, apart from the agents'
cost. A message that waits for the sandbox is a bubble
with one live line, not a queued follow-up. Files, changes and terminals are the
sandbox's own (`thread_id`), and nothing offers the project's folder on the
computer. The logos are copies of the desktop's files in
`src/generated/service-marks.json`; a test keeps them equal.

`node --experimental-strip-types perf/sandbox-fixture.mjs` is a sample daemon with a
thread in every one of these states, for looking at the screens;
`KYBERN_FIXTURE_OLD=1` is a computer that knows no sandboxes.

## Follow-ups

During a turn, **Queue follow-up** sends the prompt after the current work
finishes. Queued prompts can be edited or removed; editing preserves their
position and attached context. For Codex and Pi, **Steer now** delivers input within the
current turn through the provider’s native steering API. Other providers retain queuing.
Failed submissions retain the composer text. Stop remains a separate action.

These features require the accompanying daemon changes as well as the new
mobile JavaScript bundle. Updating only the phone does not update the daemon.

## Implementation

- `app/`: native routes and screens.
- `src/features/`: composer, transcript, approvals, files, changes, and terminal.
- `src/ui/`: typography, Ink tokens, accessible touch controls, and motion.
- `src/state/runtime.ts`: secure connections, subscriptions, and snapshot hydration.
- `packages/kybern-client`: shared typed RPC client, transcript projection, and
  provider input normalization, also used by desktop.

Hydration begins after subscription acknowledgement and replays buffered events
past the snapshot sequence. Reconnects reload subscribed threads. Every event is
folded, while streamed UI notifications are coalesced to 32 ms.

The terminal embeds xterm 6.0.0 and addon-fit 0.11.0 with no CDN access. Its WebView
receives terminal bytes, never connection tokens. To rebuild the vendored bundle,
install the two pinned packages into a scratch folder, then run:

```sh
XTERM_PACKAGES=/path/to/scratch node apps/mobile/scripts/build-terminal.mjs
```

Expo SDK 58's template supplies the UIScene lifecycle the iOS 27 SDK requires
(`SceneDelegate: ExpoAppSceneDelegate`). Native `ios/` and `android/`
directories are generated and ignored.

## Verify

```sh
cd apps/mobile
pnpm typecheck
pnpm test
pnpm exec expo-doctor
pnpm export
# Shared transcript coverage (mobile's projection included):
cd ../..
node --experimental-strip-types --test packages/kybern-client/tests/transcript.test.mjs
```

The native app has been exercised on an iPhone 17 Pro simulator with iOS 27 against
a scratch daemon and a real agent. Android and physical-device performance still
need device testing. This client does not register for push notifications while
suspended; agents continue on the computer, and foregrounding reconnects and
restores state. Desktop notification settings apply to the computer.

## Mobile navigation

The project control above the composer opens a searchable project picker with
an Add project action. Browse an existing folder on the connected computer;
adding it also makes it available on desktop.

In a conversation, the top-right environment pill opens branch, changes, commit,
repository, pull request, and thread actions. Separate floating pills above the
composer open Files, Terminal, and Tasks & agents. The bars' material hugs the
edge (`ChromeBar`): the top one covers the status bar and header and dissolves
just below it; the bottom one starts clear at the bar's top edge and is solid
24 pt into it, so the conversation stays sharp right up to the composer.

Type `@` for project files and installed plugins, `$` for skills, or `/` for
commands and skills. Suggestions appear at the caret inside the composer and
preserve surrounding text. Native harness commands remain editable before
sending; local navigation commands execute on selection. New-thread composers
allow agent, model, reasoning, permission, and workspace setup. Existing threads
keep their agent and workspace while exposing model, reasoning, permissions,
context usage, queue/stop controls, and session-specific commands. Permissions,
model/reasoning, and usage open picker sheets without expanding the input: custom
morphing surfaces on Android and native sheets on iOS.

The composer's + menu offers Camera, Photos, Files, Plugins, and Project files.
It also offers Conversation: search the current project by default, expand the
search to other projects on the connected computer, and add a stable
conversation reference as a readable chip. References never wake or read the
selected conversation by themselves; an agent must explicitly use its thread
tools after the message is sent.
Photos opens the system photo library. Camera expands from the composer into a
rounded bottom panel on both platforms, keeping the conversation visible above it.
Capture and lens controls sit inside the preview, with Retake and Use photo after capture. Camera
access is requested only from this flow; denied access links to system settings.
An upload failure retains the captured photo for retry. A successful upload
morphs the preview into its measured attachment thumbnail, which participates in
the existing acknowledged-message send transition. Reduced motion uses fades.
The photo picker dependency and permission copy require a new native build.
Android's camera preview uses a small pinned `expo-camera` patch so the live
preview respects the animated panel's rounded clipping. Keep the patch and
`expo.autolinking.android.buildFromSource: ["expo-camera"]` together; prebuilt
camera binaries do not include local source patches. This change requires a
new APK and is not delivered by a JavaScript-only update.

On iPad, the same patch enables camera access during multitasking when
AVFoundation reports support, before starting the capture session. This keeps
the camera usable in a narrow window and Stage Manager as well as full-screen.
Keep `expo.autolinking.ios.buildFromSource: ["expo-camera"]` enabled too: the
precompiled framework does not contain this fix. Install a new signed iOS build
for camera changes; an EAS Update cannot change the native capture session.
The iOS attachment menu waits for the native modal's `onDismiss` before opening
Photos, Files, or Camera. An animation completion alone is too early to present
the next native screen. `tests/menu-dismissal.test.mjs` covers this handoff,
including Reduce Motion and Android's separate dismissal behavior.
See the [physical iPad verification](perf/ipad-attachments-2026-09-10.md) for
the distinct causes, release-build checks, and device-test limits.

Threads (phone) and the iPad sidebar share one row and one set of rules
(`src/state/threadList.ts`, `src/features/ThreadRows.tsx`): the agent's mark,
title and status, two lines of the latest reply, then project, machine and the
thread's pull requests (see the inbox section of `docs/design-system.md`).
Unread marks and dismissed attention are kept per computer in a small JSON file
(`src/state/prefs.ts`); waiting requests come from `threads.list` activity.
Delegated and subagent children nest under their parent while they work
(`visibleSubagentThreads`). Swipe to pin or archive (Archive has no Undo: there
is no unarchive method). Settings, the agent filter, archived threads and
"Mark all as read" live in the Threads header; the iPad sidebar uses the system
chrome material, shows the active space as its title and never wraps its filter.

Spaces group projects (`src/state/spaces.ts`, shared `spaces.ts` rules). The
active space is this phone's choice, remembered per computer, and scopes the
Threads list, the sidebar, Projects and the project picker. Spaces can be
created, renamed, recoloured, reordered and deleted (not the default space);
projects move between spaces from their menu. `spaces.changed` keeps every
client in step. Projects are listed in the reader's order (Move up / Move down,
kept per computer); a group project offers the shared AGENTS.md / CLAUDE.md.

Settings is a grouped list ("This phone", then the computer) with a page per
category; on iPad the list is a rail beside the open page. Pages follow
`settings.changed`, so edits made on the computer show at once. A phone paired
with a code has the client scope only: Access shows which computer and how it is
connected, and says to manage paired devices and Tailscale on the computer.

Task activity retains parent/child relationships, separate agent transcripts,
live process output, status and provider-supported stop/background controls.
Reconnecting restores task state from the daemon; foreground completion does not
hide background activity. Work continues on the computer when the phone sleeps.
Delegated Kybern helpers appear behind a compact agents disclosure above the
composer. It shows active and attention counts; expand it for readable helper
names, status, and navigation. The phone's Threads list and iPad sidebar group
spawned conversations beneath their parent, collapsed by default. Search and
filters continue to show matching conversations directly.

Messages from other agents and delegated results appear as their own cards in
the conversation. Any thread another thread started shows a **Back to main
conversation** link above its composer.

Project details offer a persistent Coordinator conversation. **Create
Coordinator** opens or creates the project's Coordinator with the harness, model,
effort and permission you last chose for new threads; later visits reopen the
same conversation. The Coordinator plans work and delegates it to other agents,
which appear in the same disclosure above the composer. Archive the
Coordinator from its conversation menu to free the slot for a new one.

The Coordinator's composer can switch harness, model, or effort while its thread
is idle or failed. The switch keeps that conversation and starts a fresh
provider session. Claude Code, OpenCode, and Pi/OMP block the Coordinator from
editing files. Codex and Grok Build cannot, so the harness list says "Edits not
blocked on" them.

Connect a computer supports live camera QR scanning, importing a QR image,
and manual pairing. Camera permission is requested only when enabling it.
The simulator can verify QR image decoding; a physical device is required to
verify live camera capture.

The Kybern logo and app icon reuse the desktop artwork. Harness artwork is
stored in `src/generated/provider-marks.json`, rendered once from the retired
Tauri app's icon set; edit that file directly to change a mark.
The default dark surfaces match desktop Ink (`#181818`) with neutral grays;
blue links, green additions, and red removals retain semantic meaning.

Files uses a virtualized native adaptation of BeUI's expandable file tree. Opening
a file pushes a separate screen and preserves the tree's expansion and selection
when returning. Text source has lexical syntax colors; Markdown has Preview/Raw
controls. Previews read at most 128 KB and label truncation. Copy and Add to message
remain available in the file screen.

BeUI's question-card flow is adapted in `src/components/beui`: single and multiple
selection, custom answers, previous/next navigation, and an editable review before
submission. Existing provider response formats and connector approvals are retained.
Agent and effort choices use compact rows inside the model sheet. Thread scrolling
uses LegendList with an initial position at the end, stable row identities, and
preserved expansion state. Recent history loads first (60 projected entries);
earlier pages load as the reader scrolls up. Older daemons return full history and
remain supported. The Latest control does not change bottom content padding.
On iOS, native scroll anchoring stays enabled while switching between following
and browsing, preventing intermittent jumps to the start of loaded history.
See the [physical iPad scroll check](perf/ipad-scroll-2026-09-10.md).
Completed turns show the final answer, with preceding narration, reasoning, and
tool results behind an expandable "Worked for…" row. Running turns stay in order;
pending approvals, errors, and continuing background work remain visible. Expanded
work uses individual virtual rows and retains its open state while scrolling.
The Files and Terminal shortcuts are icon buttons.

The thread header has one ellipsis button. Its menu uses the shape-morph model
from liquid-gooey (MIT; attribution in `src/components/liquid`): a leading center
spring, a following size spring, and a rounded silhouette that settles into the
panel. The blur and labels are separate; text stays unscaled. Closing morphs back
to the measured button before unmounting, while Reduce Motion uses a short fade.
The menu is capped at 272 points wide with compact section spacing and 44-point
minimum touch targets.
Android menus, dialogs, and picker sheets use opaque themed surfaces, following
the liquid-gooey motion model. Dialogs and sheets share the menu's mass and size
springs; content stays unscaled, and dialog actions and navigation removal wait
for the exit to finish. Picker sheets rise from below the display, with the panel's
motion leading a small outline and corner adjustment. Sheets dismiss with Back,
the close button, the backdrop, or a header drag.
`src/ui/Alert.tsx` provides confirmations and editable prompts, `Toggle.tsx`
provides the shaped toggle, and `AndroidNavigation.tsx` provides custom headers
and sheets. Loading and pull-to-refresh visuals are custom too. Use these shared
components for new Android UI. iOS retains its native controls and glass treatment.
Reduce Motion removes the spatial morph and retains a short fade.

Terminal
uses the app theme, an edge-to-edge xterm canvas and scrollable groups of shell
keys above the native keyboard. Control applies to the next typed character.
Input edits, including Unicode composition, are translated into ordered PTY writes;
terminal resizing follows the viewport and selected shell.

Live assistant text uses a bounded adaptive reveal buffer with 32 ms display
commits. Completed paragraphs keep their native views, while completion, changes
to existing text, reduced motion, backgrounding and offscreen rows catch up without
a reveal delay. See [the mobile cadence check](perf/streaming-2026-09-09.md) for
reproducible measurements and their limits.

Recent conversations stay in a bounded memory cache while the app is open.
Reopening a cached thread avoids another download. Loaded closed threads receive
live events too. Updated daemons signal when reconnect replay is complete, so the
app can validate cached content without fetching it again. Older daemons, missing
cache entries, and changed history fall back to snapshot requests. Switching
computers or restarting the app clears this session cache. See
[remote connection verification](../gpuix/perf/tauri/remote-connections-2026-09-10.md).

During a running turn, consecutive successful completed tools fold into an
expandable work row. Narration, active tools, errors, approvals, and agent launches
stay visible. Expanding work uses individual virtual rows.

## EAS

For long-thread loading, Android rendering measurements, and verification limits,
see [the long-history report](perf/long-history-2026-09-09.md).

The project belongs to the personal account **treshnanda**:
https://expo.dev/accounts/treshnanda/projects/kybern-mobile

Run these commands from `apps/mobile`:

```sh
# Installable Android development app (connects to Metro):
npx eas-cli@latest build --platform android --profile development
# Android APK that runs without Metro, for the Dev track or for Stable:
npx eas-cli@latest build --platform android --profile dev
npx eas-cli@latest build --platform android --profile preview
# iOS simulator development app:
npx eas-cli@latest build --platform ios --profile development-simulator
# Store builds:
npx eas-cli@latest build --platform all --profile production
# Compatible JavaScript update, to the Dev track first:
npx eas-cli@latest update --channel dev --environment preview --platform android --message "Describe the fix"
```

Settings → App updates chooses the update track: Stable is the channel `preview`
(every install from before 0.4.0 follows it, so it keeps that name), Dev the
channel `dev`. The channel in the build is only the default. The person's choice is
the channel override expo-updates keeps, so it outlives a new APK, and
`patches/expo-updates@58.0.23.patch` keeps the update inside the APK startable on
both. New native parts need a new APK: the app reads its track's `kybern.json`,
which `scripts/app-file.mjs` writes. How an update and an APK get to Dev and then
to Stable is in [RELEASING.md](../../RELEASING.md#the-phone-app).

Production builds use their own channel; runtime compatibility uses the native
fingerprint, which is the same for builds of both tracks from one commit. Native dependencies,
plugins, and configuration changes need a new binary. Do not override the
fingerprint to force incompatible updates. APKs built before OTA was enabled need
one new install. Updates download on launch without blocking startup and apply on
the next launch; Settings → App updates offers a manual check and restart.
Verify the build and update runtime fingerprints match before delivery. An OTA
does not update the computer's daemon; bounded history requires the daemon's
optional `threads.get` pagination support.

Physical iOS development builds require Apple signing and registered devices.
Store submission credentials are configured when preparing a release. Native changes, including Android
system appearance, require a new development build; Metro reload is insufficient.

Android draws Hugeicons (`@hugeicons/react-native`, the free stroke-rounded set) where iOS
draws SF Symbols; `src/ui/icons.ts` pairs them. Root surfaces and
system bar content follow the selected appearance. The terminal empty state keeps
its own responsive inset while an open shell retains the full canvas. Latest sits
at the trailing edge of the Files, Terminal, and Tasks & agents row.

Native sockets send the device credential in an authorization header and explicitly
use the existing trusted Kybern app origin (`tauri://localhost`, kept from the
retired Tauri app because daemons trust it). Android otherwise
synthesizes the server's HTTP origin, which the daemon's browser-origin allowlist
rejects after successful pairing. Browser clients retain the single-use ticket
flow. This transport fix is JavaScript-only and works with existing Mac daemons.

The Android release manifest explicitly allows direct LAN/Tailscale HTTP and
WebSocket endpoints through `plugins/withAndroidLocalNetworking.js`. Expo Go's
network defaults are not sufficient to verify a standalone APK. Preview and
production builds auto-increment the remotely managed native build number.
