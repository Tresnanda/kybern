# Sandboxes: threads that run in a cloud box

Agents can run in a cloud computer on the user's own account at a sandbox service (instabox, Boat and others).
This is the contract between the parts of that feature: the shape, who owns what, and which seams to build on.

Status: on by default (`Settings.sandboxes.enabled`), and idle until a service is connected. A thread runs in a box, survives lost connections and
sleeps; what is still missing is listed per task at the end.

## Words

| Word | Meaning |
| --- | --- |
| Sandbox service | A company that rents out boxes. Never "provider", which is an agent harness in Kybern. |
| Box | One virtual machine at a service, for one or more threads of one project. The UI says "sandbox". |
| Home machine | The daemon that owns the thread, keeps the full copy and dials the box. |
| Box daemon | `kybernd` in the box, in box mode. Clients never see it. |
| Prepared box | A sleeping box set up for one project, copied for each new box. |
| Place | A thread in a box: its own checkout, branch, saved work and event position. |

## Shape

```text
client ──ws──> home daemon ──────────────── private link ───────────────> box daemon ──> agents
               owns the threads              home always dials             does the work
               home copy of every event      one socket per box, for       its own event log
                                             all of its threads
               `sandbox/` + sandbox tables    link token + daemon token     box mode, one project
```

- The home machine owns the thread. It is an ordinary `Thread` with a `sandbox` record. Project, title, pin and archive
  state are the home machine's, and a box can't change them. A client that has never heard of sandboxes still works.
- The box daemon runs the agent, its checkpoints, files, terminals and previews. No part of the orchestrator learns to
  work on a remote folder.
- A box belongs to one project on one service and holds one or more threads of that project. A thread is in at most one
  box at a time. Each thread has a checkout and a branch of its own there.
- The box is hostile: an agent has full control of it. Everything it sends is checked against a short allow-list.
- **The box is the trust boundary, not the thread.** Threads in one box can read each other's files, change them, and
  speak for each other. The home machine accepts only what names a thread *it* placed in that box, and nothing a box
  says can reach another box, another project or a thread that runs elsewhere.
- The thread and the project have the same ids on both sides, and a message keeps the id its client gave it. Nothing has
  to be translated, and a request that is sent twice runs once.

## Who owns what

| Fact | Owner | Where |
| --- | --- | --- |
| Project, title, pin, archive, Older, settings | home | `threads`, `projects` |
| Sandbox record of a thread | home | `threads.sandbox` (`Store::thread_set_sandbox`), sent as `Thread.sandbox` |
| Box, its service id, state and identity | home | `sandbox_boxes` |
| Which threads are in it, where, and each one's event position | home | `sandbox_box_threads` |
| Turn state, messages, tool calls, approvals, checkpoints | box | copied home as events |
| Files, git, terminals, previews | box | asked for through the link while it is awake |
| Service API keys | home | secret store, never SQLite, logs or errors |
| The box daemon's token | box | asked for at each connection (`box_mode::start_command`), kept in memory only |

## Wire types

`crates/kybern-protocol/src/sandbox.rs`, mirrored in `packages/kybern-client/src/types.ts`. Additive only: no
`PROTOCOL_VERSION` change.

- `ThreadSandbox` (`Thread.sandbox`): `service`, `box_id`, `name` (see Names; absent before there is one), `checkout` (the thread's folder in the box), `state` (what
  the service says), `stage` (where the thread is in its life), `step` (while starting), `problem` (while failed),
  `since`. A change is sent as a normal `thread_updated` event. `stage` is the thread's own (`working`, `idle`) unless
  its box can't do anything: threads that share a box are asleep, starting or failed together. Threads with the same
  `box_id` share a box, so a client needs no other list to show who is in it.
- `SandboxRequest` (`ThreadsCreateParams.sandbox`): run a new thread in a sandbox. `box_id` joins an existing box of the
  same project and service, waking it; without it a new box is made. A box of another project, or one that is being
  deleted, is refused with `sandbox_box_unavailable`. `size` is an id from `sandboxes.sizes` for a new box; without it
  the service's usual one is made. An unknown size, or one together with `box_id`, is refused.
  `new` asks for a new one even when one was made ahead of time. `system` is what a new box runs ("Systems").
- `sandboxes.create`, `sandboxes.ahead`, `sandboxes.retry`, `sandboxes.delete` and `sandboxes.rename` (`sandbox_ahead.rs`,
  feature `sandboxes.ahead.v1`): see "Made ahead of time" and "Names". `sandboxes.ahead.changed` carries the `SandboxAhead`
  that changed.
- `SandboxSystem` (`sandbox_systems.rs`, feature `sandbox.systems.v1`): `system` in `SandboxRequest`, `SandboxesCreateParams`,
  `ThreadSandbox`, `SandboxAhead` and `SandboxListItem`, absent for the standard one, and `SandboxServiceInfo.systems` with what a
  service offers. A name that a newer daemon sends reads as none.
- `features::SANDBOX_GROUPS_V1` (`sandboxes.groups.v1`): a group of repositories can run in a sandbox. Clients offer it only then.
- `SandboxSettings` (`Settings.sandboxes`): `enabled`, and `agents` for what agents may do by themselves. Later tasks add
  fields with serde defaults.
- `features::SANDBOXES_V1` (`sandboxes.v1`) in `daemon.info.features`, listed whether or not the setting is on.
- `sandbox_subjects`: the `Problem.subject` values clients word.
- `sandbox.get`, `sandbox.sleep`, `sandbox.delete` and `sandbox.check_out`: for clients. A deletion names the threads the
  user was told about and is refused with `sandbox_box_unavailable` when others joined since.
- `sandbox.get` also says what a deletion now would lose (`unsaved_work`: each thread with the time of its last save), and
  what a sandbox that vanished took along (`lost`). `sandbox.delete` takes the former as `without_saving` when the user
  accepts that. `deleting` says that a deletion was asked for and still waits for that work. See "A way out".
- `sandboxes.cost`, `sandbox.retry` and `sandbox.run_here` (`sandbox_cost.rs`): what sandboxes cost, and what a thread
  whose sandbox failed can do ("Cost, limit and recovery"). `days` splits the total by day, in the zone the month is
  counted in; a machine that is older sends none, so its part of the total is on no day.
- `sandboxes.list` and `sandboxes.prepared.delete` (`sandbox_list.rs`, feature `sandboxes.list.v1`): the sandboxes this
  machine keeps ("The Sandboxes page"). `sandboxes.changed` says that the answer is another one now, at most every 300 ms.
- `sandbox.screen.open`, `sandbox.screen.control` and `sandbox.wake` (feature `sandbox.screen.v1`), and `ThreadSandbox.screen`:
  see "The screen".
- `SandboxSettings.monthly_limit`, and the card `kybern_sandbox_limit` that asks when it is reached.
- `SandboxStep`: `preparing_box` while the box daemon is downloaded and installed, `installing_agent` while the thread's
  agent is, `updating` while the thread waits for the box daemon to be replaced ("An older box daemon").
- `box.open`, `box.asset.put`, `box.answer`, `box.commits`, `box.save`, `box.restore`, `box.leave`, `box.activity` and the
  notification `box.request`: only between the home machine and a daemon in box mode. Every
  other daemon answers `METHOD_NOT_FOUND`. A `BoxRequest` names its thread.
- `BoxOpenResult.starts`: the last starts of the box daemon, each with the newest event it found. `BoxGitParams` and
  `BoxOpenParams` have `push_through_home`: whether pushes go through this machine.
- `Thread.cwd` of a sandbox thread is a folder of the home machine that never exists, so no code here can take one of
  its own folders for the box's.

```text
starting → working ⇄ idle → asleep → (wake) → working
any stage → saving → deleted → (reply) → starting
any stage → failed (messages kept)
```

### Changed since the first version

- Threads share boxes: `SandboxRequest.box_id`, `BoxRequest.thread_id`, `sandbox_box_unavailable`.
- `SandboxBoxRow` lost `thread_id`, `last_box_event`, `saved_at` and `saved` to the new `BoxThreadRow`, and got
  `closing_at`. `RunningRow` lost `thread_id`. `sandbox_box_insert` takes the first thread's place, `sandbox_box_of`
  returns the box and the place, and `sandbox_places_of` replaces `sandbox_box_history`.
- New: the `box.*` methods with their types, `Store::box_event_store` and `Store::sandbox_box_rewind`, and
  `ThreadSandbox.checkout`.
- `ThreadSandbox.name`, and boxes named after their project instead of their id.
- `BoxSpec.service_sign_ins` names agents, with `needed_sign_ins` beside it, `BoxInfo.service_sign_ins` says what a box
  has, and `ServiceErrorKind::NoSignIns` that the account has none. `sandbox.sign_ins.prefer` replaced `use_service`:
  the service's own sign-ins come first and need no permission. New for clients: `SandboxSignIn.prefer` and `.services`,
  `SandboxServiceInfo.start` and `.sign_ins_bring_others`, `ThreadSandbox.slow_start`, and the sign-in method
  `setup_token`.
- A new message goes on after a failed turn: the box daemon makes the thread idle again when it takes the message.
- `CommandOutput.cut`, and the error kinds `KeyExpired`, `KeyLimited` and `RateLimited` with a subject each.
- `BoxInfo.running_since`, and `BoxActivityResult.visitor_idle_seconds`: when a person last did something in the box
  past Kybern.

## Store

Migrations v39 and v40 (`seen_at` and `at_least` of `sandbox_running`); accessors in
`crates/kybern-store/src/sandboxes.rs`. Later tasks should not need another one: each table has a `data` JSON object for
facts without a column, except `sandbox_running`.

| Table | What | Written by |
| --- | --- | --- |
| `threads.sandbox` | JSON `ThreadSandbox`. A thread upsert never touches it. | foundation, 2b (stages) |
| `sandbox_services` | Connected services and their last check. No key. | 2a |
| `sandbox_projects` | Per project and service: setup steps, allowed env files, whether agents may create boxes | 2c, 3f |
| `sandbox_prepared` | Prepared boxes | 2c |
| `sandbox_boxes` | Every box, for one project | foundation; `awake_until`, `closing_at`, `deleted_at` 2b |
| `sandbox_box_threads` | The threads of each box, those that left included: checkout, branch, event position, what was saved | foundation; `saved*` and leaving 2b |
| `sandbox_running` | One row per stretch a box was awake, prepared ones too, with the price then and when it was last seen | `cost.rs` only |

`Store::sandbox_box_join` keeps the rules on sharing in one transaction, and answers with a `JoinRefusal`. Set
`closing_at` before the last save of a box that is to be deleted: from then on nobody can join it. Setting `deleted_at`
takes every thread out. The place of a thread that left stays, with its saved work and its event position.

`Store::box_event_store` stores one box event in its thread and moves that thread's position in the same transaction. It
is the only writer that moves `last_box_event` forward. `Store::sandbox_box_rewind` moves it back when a box that lost
power comes back without its last events: they are here already, and what follows them in the box is new. It compares the
starts of the box daemon with the ones it knows (`data.starts` of the place), so it also notices when the box has
written as many new events as it lost.

A thread's `checkout_path` is relative to the box's `work_dir` (`sandbox::work_dir(&row)`). It never changes, also not
in its next box, because agents look up conversations by folder. The thread a box is made for works in the project's
folder itself, where a prepared box has everything installed. A thread that joins gets a worktree in a folder named
after its id.

Box and prepared rows have no foreign keys to threads and projects: a box must stay known until it is gone at the
service, even when its thread or project went first. Change rows with the `*_update` closures, which run in one
transaction.

Secrets go in the secret store under `sandbox.service.<service>` (API key), `sandbox.sign_in.<provider>` (agent
sign-ins) and `sandbox.github.token` (a pasted GitHub token).

`data` keys of 2b: `sandbox_boxes.data.life` (the stored `BoxLife`, written by the keeper only) and, per place,
`restore` (the saved work still has to go into this box), `saved_seq` (the thread's last event in the save) and `pushed`
(branch to commit, for every branch this machine pushed for it).

More `data` keys:

| Where | Key | What |
| --- | --- | --- |
| `sandbox_boxes`, `sandbox_prepared` | `account` | The service account the box was made in. With another one connected it is left alone. |
| `sandbox_boxes` | `asked` | The service was asked to make it, so one without a service id is looked for when it goes. |
| `sandbox_boxes` | `deleting` | Kybern asked the service to delete it. It is taken back when that fails or the box runs again. |
| `sandbox_boxes` | `lost` | The threads that lost work when the box went. |
| `sandbox_box_threads` | `lost` | What `sandbox.get` says about it (`SandboxLost`). |
| `sandbox_boxes` | `found_again` | It seemed gone and still exists with unsaved work, so the sweep doesn't delete it. |
| `sandbox_boxes` | `left_waiting` | Messages that waited when the user asked to delete. They stay queued and go with the next one. |
| `sandbox_projects` (per service) | `agents` | The agents its boxes come without. |
| `sandbox_prepared` | `agents` | The agents it was given. |

## Saving, sleeping, deleting

One task, `keep.rs`, looks after every box. Workers, threads and clients tell it what happened (`Sandboxes::tell`), and
once every 30 seconds it asks each awake box what still runs there. `life.rs` decides as a value, without a clock or a
service: facts go in with their time, one action at a time comes out.

```text
turn ends ──> Save(thread) ── confirmed at home ──> quiet for 5 minutes ──> Sleep
archived ───> Save(thread) ──> Remove(thread), or Delete with the last one
14 days unused, or "Delete sandbox" ──> Wake if needed ──> Save(every unsaved thread) ──> Delete
```

- Work and conversation are per thread. Sleep, wake and deletion are the box's, so one busy thread keeps it awake, and one
  failed save keeps it from being deleted. A failed save is tried again after 1 minute, doubling up to 12 hours.
- Terminals in use, open previews and background jobs keep a box awake. Only an answer from the box just now can make it
  count as idle, never what was seen before this machine slept or restarted.
- A save is a job in the box with an id. It has up to three parts: a git bundle, the ignored files worth keeping and the
  agent's conversation. The home machine checks each part, keeps the commits under `refs/kybern/sandbox/<thread>/` in the
  project's checkout and the rest in `<data>/sandbox-saves/<thread>/`, and only then calls the thread saved. What never
  comes along is in `leave_out.rs`.
- Restoring is per thread: the next message of a thread without a box makes one, puts the work back and resumes the
  agent. An agent that can't resume starts with the hand-off note, and the thread says so. Antigravity's conversation is
  its SQLite database `conversations/<id>.db`, copied with `VACUUM INTO` while `agy` may have it open; in a box that is
  all `session/load` needs. A binary part like it has its logins masked byte for byte, so it still opens.
- "Check out branch" makes a new worktree on a new branch. Nothing from a box touches a branch or folder of the user, and no
  hook, filter or submodule from it runs.
- **Files that start programs** are never taken from a box: settings, hooks, plugins, tools and MCP lists that a harness
  or git runs by itself, in every folder. `runs_programs.rs` is the one list, and it also covers what the project's own
  settings name or link to. Where such a file differs, the new worktree has the version of the project's checkout (its
  `HEAD`), or none, and the notice names it. The box's version stays in the saved branch. This holds for "Check out
  branch" and Run on this computer. A new harness, or a new file that one reads, goes into that list.
- A save, an event or a picture is refused when less than 2 GiB would stay free on this machine's disk (`has_room`). The
  work stays in the box and is saved later. There is no limit per box.
- A message that was offered to the box counts as unsaved work (`Event::Given`) until a save that includes its turn.

### A box somebody else woke

People wake a box at its service, a service can fail to pause one, and a prepared box can stay on after a copy. Nobody
tells Kybern, so `patrol.rs` asks. It makes one `list` call to a service, every 3 minutes while this machine has a box
there that it isn't connected to, or a prepared one, and every minute while such a box runs. At once after a start and after this
machine slept. A service that asks to be left alone is, for as long as it says.

**The rule.** A person may be at work in a box that was woken elsewhere, so it is never put to sleep at once, and never left
on for long:

| What runs | What happens |
| --- | --- |
| A thread's box | It is connected to like any other, shown as on and counted. It sleeps when Kybern's own rules say so (nothing of ours for 5 minutes) **and** 15 minutes after the last sign of a person. That it was woken is the first sign. |
| One that can't be connected to | It sleeps 30 minutes after it was found, or 12 hours (`probe::ALONE`) when an agent worked in it as far as is known. Not while a message waits for it. |
| A prepared box | It sleeps 30 minutes after it was found, and never while it is copied. Looking into it would take a command, which is use to the service. |
| Anything else | Nothing. Only a box that this store has under the same id of Kybern's *and* the service's is touched. |

- **Signs of a person** come from the box itself (`visitor.rs`), since no service tells them: a new login (SSH or the
  service's command line), a command that runs over SSH, and input in a terminal that neither Kybern nor its agents opened.
  A command or a program that only prints counts for an hour. An open connection is no sign: instabox keeps one open
  after a command. Someone who only uses the service's desktop is not seen, and has the 15 minutes.
- **15 minutes, not 5,** because a box that was paused on purpose refuses that person's next command until they resume
  it. "Sleep now" doesn't wait for anybody.
- **What they changed** in a thread's checkout is saved before the box sleeps or is deleted (`Event::Touched`), and their
  visit counts as use for the 14 days.
- **An older box daemon** doesn't tell of people, so such a box sleeps 15 minutes after it was found.

### A box its service paused

A service can pause a box while an agent works in it: the plan ended, the credit is used up, the longest run is reached.
Nothing in the box can say so. `paused.rs` has the words, `worker.rs` acts.

| What is known | What happens |
| --- | --- |
| The service says that the box sleeps, and that it did that by itself (`SandboxService::paused`) | The turn is over here at once. The box is asked for again. When it runs, the turn goes on. When that is refused, its threads are `failed` with "… paused this sandbox" and the service's reason, or none, and the agent's parent hears of it. |
| It sleeps, and somebody asked for that or nobody tells who | `asleep`, as ever. Kybern on another machine or a person can have done it. |
| The service refuses to say how the box is (a key, a plan) | The thread says what is wrong. Its turn stays: the agent may be at work. |
| No answer, or no connection | Nothing is said and no turn ends. It is tried again. |

- **Who did it:** instabox keeps its last operations, each with the reason when it was its own (`trigger`); one without was
  asked for with its API, as by any Kybern. Boat only tells of its stop timer.
- **When it is found:** when the connection ends, about a minute after the pause. When the service gave no answer then, or a
  gateway keeps the connection of a paused box open, `patrol.rs` finds it in its next round: it also asks about boxes that
  didn't answer the last look (`BoxHandle::silent`), and has the worker look at one that should run and doesn't.
- **Going on:** by Try again, by a message, when somebody wakes the box at its service, or when one of the keeper's tries to
  save the work is let through (after 1 minute, doubling up to 12 hours; at the end of a cooldown that the service names).
- **The parent** gets the result after all when the turn it was told is over goes on (`sandbox_works_again`).

### A way out

Every box costs money while it exists, so there is always a way to get rid of it, and nothing automatic loses work.

- **Deleting without saving:** a deletion saves first. When that keeps failing, the user can delete all the same. The
  client asks once `deleting` is set, shows `unsaved_work` and sends exactly that back as `without_saving`. The call is refused as a conflict when a thread
  with unsaved work is not named, or was saved longer ago than the user was told. Only a person does this: no agent
  tool, timer or sweep has it, and the CLI wants a terminal and the word typed out.
- **Removing a project** is refused with `sandbox_project_has_boxes` while a thread of it has a box. The refusal's action
  (`sandbox_delete`, `params.threads`: one thread of each box) leads to their deletion. Its prepared boxes are deleted by
  themselves.
- **The sweep** (`left::sweep`, at start and every hour) lists the boxes at each connected service and deletes those that
  this machine's store asked for and no longer needs: a creation or deletion whose answer was lost, a cut-short prepared
  box. The label is not enough: the box's id has to be in this store, with that service and account. Another machine's
  box, or a stranger's with a copied label, is left alone. A box that still belongs to a thread is adopted instead.
- **Notices about the box** (lost, found again, not deleted yet) are `provider_notice` events without a turn whose `data`
  has `kind: "sandbox"`, and `lost` when it vanished with work. They stand after the thread's last turn, outside its folded
  work. A client hides a loss that the thread's card says already.
- **Disconnecting a service** names the threads of every machine that have a box there and keeps the rows, so connecting
  the same account again finds the boxes.
- **A machine that was removed** from the network leaves its boxes at the service. The others keep its last report
  (`network.sandboxes.left.<machine>`) and say so at the service in Settings (`sandbox_left_by_removed`) until the box is
  gone there. None of them deletes it: they have neither its row nor its work.

### A box that stops without warning

A service may cut a box's power at any moment. The fake service always does.

- Commits, the index and the saves are written out: git in the box runs with `core.fsync=committed`, and a save is on
  disk (`power_loss::write_out`) before it is offered. Git's locks from before the box's start are removed.
- Events the box lost stay here. A turn it doesn't know any more ends as interrupted, with a notice that the last moments
  may be missing.
- A message whose turn was lost can be answered again, so its answer may be there twice. What the box does again counts as
  unsaved.
- A woken box goes on with its queue at once. When it needs its home machine for that, it waits up to a minute for it.

## Cost, limit and recovery

`cost.rs` counts. Every amount is an estimate, running time times the hourly price, in whole millionths of a currency.

- **A stretch** begins when a box is asked to run and ends when Kybern stopped it. Each look at an awake box moves
  `seen_at`. A box found asleep or gone more than two minutes after that ends there and is `at_least`, because nobody
  knows when it stopped. One that still runs after this machine was off counts as running all the time. One that was
  woken elsewhere counts from when its service says it began (`BoxInfo::running_since`), never before the end of the last
  stretch. If the service doesn't say, it counts from when it was seen and is `at_least`. A missing price is
  asked for again at each look, and the amount is "at least" until there is one.
- **The month** begins in the time zone of the caller, else of the limit, else of this machine. It is the sum over the
  person's machines ("One set of settings").
- **The limit** is only looked at right before a box is created (`cost::admit`), under one lock. A new box takes its price
  for a whole hour at once (`data.held`), so two starts can't take the same room. At the limit every thread that waits
  for the box gets the card; "allow once" stays with the box (`data.limit_allowed`), a no makes the threads fail with
  `sandbox_monthly_limit`. Waking and joining never ask, and a prepared box is quietly not made.
- **Agents** are refused at the limit, before a sandbox is created and before a sleeping one wakes for them
  (`sandbox_may_spend`), and `kybern_agent_capabilities` says what is left. When the limit is reached only after that, the
  card asks the user in the new agent's thread.
- **The price of a box** an hour is in its row (`data.price`), as of its last start, for whoever shows the box.

`recover.rs` is what a person can do. **Nothing goes from a sandbox to this machine by itself**: only `sandbox.run_here`
does that, and a test holds every service failure against it.

```text
failed ──> sandbox.retry ─────> the same box again, or a new one with the saved work
       └─> sandbox.run_here ──> saved work: a new worktree with it. Otherwise the project's usual folder or worktree.
box vanished ──> nothing lost: the waiting messages go on in a new box
             └─> work lost: the thread says since when, and fails if a message waits
```

- A message stays in its place in the queue and has one owner. A message that was offered to a box nobody reaches may
  have started there, so running here is refused with `sandbox_unsaved`, like other work that isn't saved, until the
  user agrees to leave it (`leave_unsaved`).
- Only messages that this machine queued go on elsewhere. One that the box queued (`Given::Theirs`) is shown in the
  conversation as not sent when the thread leaves the box (`recover::put_aside`), and `drain_queues` never sends one.
- A turn that ran in a box can't be rewound here: its snapshot is only text the box sent. Snapshots made here have a ref.
- **An agent that couldn't start** keeps its brief in the queue, held back (`place::held`): its parent was told that it failed
  and may have found another way, so a box that comes back doesn't start it. Trying again, a new message or running it here
  gives the messages back under their ids, so the box answers each once, also one it had before the failure, and the
  delegation is open again until its result reaches the parent. Only a sandbox that vanished drops them.
- The box that a thread left stops its work when it next connects (`data.left`), and is deleted with its last thread.
- A failed thread always offers Try again and Run on this computer. `sandboxFixes` in `problems.ts` lists them after the
  fix of the problem, `mainSandboxProblem` picks one of several problems, and `describeSandboxProblem` words it. The
  daemon words problems with the service's name; the client's own words are for a daemon that sent none.

What clients draw has its words and rules in `packages/kybern-client/src/sandboxCost.ts` and `sandboxRecovery.ts`:

- **The month** is on the desktop's Sandboxes page (`sandboxes/SandboxMonth.tsx`) as a line that adds its days up, by project on the Usage page
  for that page's period (`usage/SandboxCosts.tsx`), and as a sum in Settings → Usage on the phone. Settings → Sandboxes has
  only the limit. Agent cost and sandbox cost are different money and are never added up.
- **The limit card** offers this one sandbox first, then a named higher limit, then no. Any other amount is set in
  Settings. A limit that is too low by then is refused in the card, with the daemon's own sentence. The phone stacks the three
  as equal buttons.
- **A failed or vanished sandbox** (`sandboxes/Failed.tsx`, the phone's `features/Sandbox.tsx`) has its card after the last
  message with one thing to do next and Run on this computer beside it. The next thing is the fix, and once that is done
  (`mended` in `sandboxes/store.ts`) Try again. When `sandbox_unsaved` refuses that, the person is asked, with the time of
  the last save and Cancel first. A vanished one has a card only when work was lost.
- Services, sign-ins and the switch are fixed from any computer, also for a thread another one keeps. Only a GitHub login
  is one computer's own, so there the computer is named (`sandboxFixPlace`). A phone fixes none of these and says so.

## The Sandboxes page

`list.rs` answers `sandboxes.list`: one row for each sandbox this machine keeps, and the prepared boxes. The page is about
the sandboxes, because threads are in the sidebar.

- **Who uses it** is a thread the person started. An agent is counted under the thread at the top of its chain, and the row
  carries the ids below it only so that a client can name a thread to `sandbox.sleep` and `sandbox.delete`. No client lists an
  agent by itself. `SandboxUse.provider` is that thread's own harness, whatever its agents run on; the desktop shows it as the
  sidebar's logo and says it in the row's spoken name.
- **The state** is all threads of the box together, the first that applies: being deleted, waiting for the person, couldn't
  start, starting, asleep, working, on.
- **Several machines:** each answers for its own, so a client asks every machine in reach and doesn't say which one answered
  (`sandboxes/list.ts`). What they cost is one answer about all machines, asked once. Rows can come to less than the month:
  sandboxes that were deleted cost money too.
- **An older machine** without the feature is asked for `threads.list {in_sandbox}`, and `sandboxesOfThreads` in
  `packages/kybern-client/src/sandboxList.ts` makes the same rows of it, without sizes and prepared boxes.
- **Deleting** asks with the same rows, so the question names the thread that agents work for ("13 agents of “Rebuild the
  checkout”"). A prepared box is made again after the next new sandbox of its project.

## One set of settings

A person has one set of sandbox settings, whatever machine they look from (`sandbox/shared.rs`, `sandbox_share.rs` in the
protocol, feature `sandbox.settings.v1`). Shared are the switch for sandboxes, the monthly limit, the agents' limits, the
GitHub switch, which services are connected, and for each project its setup steps, env files, GitHub switch and whether
agents may use sandboxes. Projects are matched by `RepoIdentity::key`, so one without a repository keeps its own. A group has a key of its own
(see "Groups of repositories"). The keys and
the agents' sign-ins were shared before (`sign_in/share.rs`), `prefer` included. **A GitHub login or token never leaves its
machine**; only the switch does.

- **Registers.** `peer.sandboxes.sync` swaps signed registers, `set|<setting>`; the newest change wins. It runs when two
  machines link, after a change, and at least every five minutes. `observe` compares what is kept here with what was agreed
  last (`network.sandboxes.base.v1`), so a change made while a machine was off is found and sent later, whatever made it.
- **The first time** a machine takes part it says what it had, `first|<machine>|<setting>`. While nobody changed the
  setting since, the strictest answer counts: off before on, the lower limit, the env files that every machine allowed. What
  nobody chose is no answer, so a machine that never had a limit takes the other's. Env files allowed elsewhere before the
  first sync aren't copied to a machine that was never asked: it asks once.
- **The sum.** The same call carries what a machine's boxes cost (`SandboxMachineReport`). It is asked for again before a
  box is created and before the month is shown, for up to three seconds (`FRESH_WAIT`). A machine that can't be reached
  counts with what it said last this month, and the amount is "at least" when a box of it was running.
- **How far the limit can be passed.** Two machines that decide in the same moment don't see each other's box: one box's
  first hour for each machine beyond the first. Machines that can't reach each other count what they heard last, so each of
  them could use what was left then. Boxes that exist go on, as ever. A machine with an older Kybern isn't counted and
  follows only its own limit.

## While the home machine is gone

The agent goes on, and its events come home later. Whether the box stays awake is then between the box and its service.

| Service | What keeps it awake | How long, alone |
| --- | --- | --- |
| Asks its boxes (`Capabilities::activity_probe`, instabox) | A probe in the box that asks the box daemon (`probe.rs`) | While an agent works, up to `probe::ALONE`: 12 hours after the home machine was last heard of |
| The same, once its agent is done | What is left of the last `keep_awake`: at most 10 minutes. Then the service's own idle time (30 minutes) | Up to 40 minutes |
| Doesn't ask (Boat) | The stop timer the home machine set ahead (`keep_awake`: 2 hours, renewed with 1 left) | 1 to 2 hours, then it stops, also in the middle of a turn |

- **Busy** means: a turn runs, a background job runs, or something is being prepared in the box, such as a save. A thread
  that waits for an approval or an answer isn't busy, and neither are the agents its agent started. Terminals and previews
  are for the service to see.
- **The box daemon decides**, at `/box/busy`: `{"busy": bool, "seq": <newest event>, "reason": "..."}`. The probe is a small
  shell script that passes this on (needs `curl` in the box). No answer in 3 seconds, or no daemon, is "idle".
- **A service that asks is only asked for 10 minutes** (`KEEP_PROBED_AWAKE`), again when half of them are over. That time
  goes on without this machine, also after the agent finished. Without a probe (`no_probe`) it is as much as the service grants.
- **The start command puts it there** (`--box-probe <folder>`), each time and only when it differs. So every copy and every
  older box gets it, and a prepared box has none. It holds no identity and no secret. The folder needs root: without `sudo`
  the box works as before, `sandbox_boxes.data.no_probe` is set, and the home machine logs it once.
- **The home machine counts as there** while it asks the box for anything; when connected that is at least every 30 seconds.
  Its own rules put the box to sleep then, whatever the probe says.
- **The 12 hours are no wall.** They end a turn or job that never ends. Whoever controls the box can change the probe and
  the daemon, or just use the CPU, which keeps it awake at instabox by itself. Only the service could stop that.
- An instabox free plan ends each run after 2 to 8 hours, busy or not. The probe doesn't change that.
- On Boat only an account key moves the timer. The token inside a box is refused, and no account key goes into one.

## Pushing

`push::path` is the one place that chooses. With a GitHub login in the box and an origin at GitHub, the agent pushes by
itself, and this machine sees nothing of it. Otherwise `origin` in the box pushes into an empty local repository whose
hook asks the home machine (`box_push.rs`, needs `curl` in the box), which pushes with the user's login. It may push only
to the project's origin, never the default branch, and only branches that the threads it placed in this box created, by
its own records. A force push is allowed only over a commit it pushed for them.

A box can name any commit id. `keep::sent` is what this machine sent to that box or got from it, and the bundle that
comes with a push must hold every other object its commits need. Without that a box could have a private commit of the
user pushed by its id alone. The same check guards saves.

The path follows the GitHub login. `box.git` says which one it is each time it is sent: when a box is connected, when the
switch is changed, and when `gh` signs in or out on this machine, which the keeper sees at gh's `hosts.yml`.

## Names

`crates/kybern-daemon/src/sandbox/names.rs`. A box is called after its project, `acme-web-1`, and the service shows the
same name.

- The number is the lowest one no other box of this home machine uses for that name. A deleted box frees it. A thread
  that comes back in a new box gets its old name when that is free.
- The name is recorded before the box is asked for. When the service says it is taken (`ServiceErrorKind::NameTaken`)
  the next number is recorded and tried, and at last the end of the box's id. The name is never how a box is found: that
  is its label with the box's id, so a box of somebody else with the same name is left alone.
- `sandboxes.rename` gives it a name in Kybern. That one stays, in a new box for the same thread too, whatever the service calls
  it. The service's own list keeps the old name, since not every service can change it.
- A person may rename the box at the service. Kybern takes the name over when it next reads the box's state, for every
  thread in it. It never asks for that alone and never wakes a box for it.
- What a service sends is text from outside: `names::clean` makes it one short line without control or direction
  characters.
- A box from before has `kybern-<id>`, which clients get in a short form. It isn't renamed.
- An agent may call a sandbox by its name or id. Its own label (`row.data["label"]`) comes first, and the sandbox it
  gets without asking for one is never found by name.

## The service interface

`crates/kybern-daemon/src/sandbox/service.rs`.

- `SandboxServiceKind`: a service before anyone connected: `id`, `name`, `connect(api_key)`.
  `browser_connect` is there when a person can approve Kybern on the service's own page instead of copying a key.
- `SandboxService`: one account. `check_account`, `sizes`, `agent_sign_ins`, `create`, `copy`, `state`,
  `list`, `wake`, `sleep`, `delete`, `run`, `open_link`, `keep_awake`.
- `Capabilities`: what a service can't do or does differently. Callers branch on these, never on a service's id.
  `activity_probe` names the folder of a service that asks its boxes whether they are busy. `systems` is what a new box can
  run; empty where there is one.
- `ServiceErrorKind`: what a caller may do about a failure (`passes()`: try again soon). `ServiceError::problem` words
  it.

Rules every implementation keeps:

- One call is one attempt with its own time limit. The caller retries.
- `create` and `copy` with the same `BoxSpec::id` return the box the first call made.
- Every box carries `BOX_LABEL`. A box without it is never touched.
- `BoxSpec::service_sign_ins` names the agents whose sign-in at the service itself a new box should have; empty means
  none, whatever the account has. A box gets them when it is created or never, and a copy has none, so such a box is
  created and `copy` refuses to make one. `Capabilities::names_sign_ins` is false where a box gets all of the account's
  or nothing (Boat), and `sign_ins_bring_others` is true where they come with its other logins. `create` answers
  `NoSignIns`, and makes nothing, when the service can tell that a needed one or all of them are missing.
- Output that the service shortened is marked `CommandOutput::cut`. Don't read it as whole.
- `state` never wakes a box, and a box that is gone is an answer.
- `open_link` is asked again after every wake. Programs may be gone after a sleep.
- Keys, tokens and links never reach an error message, a log or `Debug`.

### Connected services

`state.sandboxes.service(id)` is the way to a connected account (`services::connect::open` behind it). It reads the key
from the secret store and wraps the service so that a box is only changed when this machine's store has it: record a box
before asking for it, and its `service_box_id` as soon as the service answers. A box that only carries the label is
listed and left alone.

- `sandboxes.services.list`, `.connect` and `.disconnect` are the client methods. A key is checked before it is kept,
  shared sealed with the person's other machines, and never sent back. Another machine that got the key counts the
  service as connected from then on and checks the account once in the background (`connect::arrived`; at start for a
  key that was never checked there, and every other connected service is asked again for its agent sign-ins).
- A service is connected where its key is: `Sandboxes::is_connected` and `connected` are the one test for the list,
  agents, sizes and sign-ins. The `sandbox_services` row only remembers the account and the last check. A chat whose
  process started before a service was connected is closed when idle at its next turn and resumes with sandboxes for
  its agents, as `@Computer` does for its tools.
- Disconnecting forgets the key on every machine; one that is off does it when it is back. It first names the threads that
  still have a box there, on any of them.
- The program behind `open_link` listens on `0.0.0.0` in the box: Boat doesn't reach a localhost one.
- After `create` or `copy`, call `wake` to wait until commands run. On Boat it also closes a box that an organization
  would share with its members, so nothing secret goes in before it.
- A command runs for 10 minutes at most on both services. Start longer ones in the background and look again.

### Connecting in the browser

`services/browser.rs`, and `services/instabox_claim.rs` for instabox, the only service with it. Boat has pasted keys only.

```
sandboxes.connect.start ── ask instabox for a page and a code ── waiting: the client opens the page
                                      │ the person approves
         connected <── kept like a pasted key <── checking: rights, then the account <── the key, sealed as "approved"
```

- The daemon runs the flow, one per service. A second start joins it. Clients get `sandboxes.connect.changed` or ask
  `sandboxes.connect.get`; closing the sheet or Ctrl+C in the CLI is `sandboxes.connect.cancel`. A finished flow stays
  readable for a while. A daemon that stops ends it, and the person starts again.
- A client sees the page, the code and the state. The claim token and the key never leave the daemon. The page must be
  https on `instabox.sh` or a subdomain, and the code is cut to letters, digits and dashes.
- instabox hands the key out only once, so it is sealed under `sandbox.approved_key.<service>` before anything that can
  fail. It moves to `sandbox.service.<service>` when the account answered; until then the key that was there stays. If
  instabox can't be reached for the check, the next start tries the waiting key first and asks for a new approval only
  when it is refused.
- Kybern asks for `machines:read`, `machines:write` and `machines:delete`, and refuses a key with less, saying what is
  missing. A new call to instabox that needs another scope has to be added to `RIGHTS`; connected keys don't get it by
  themselves.
- The key is called "Kybern on <machine>". Nothing about the person is sent.
- `kybern sandboxes connect instabox` prints the page and the code and waits. With a key on its input it works as before.

## The connection

`sandbox/mod.rs` (`Sandboxes`, on `AppState`), `worker.rs`, `place.rs`, `link.rs`.

```text
Sandboxes::run ── one worker::work per box ── bring_up: create or wake, start the daemon, check its identity, open the link
                                           └─ serve ── one place::run per thread ── events in, messages out
```

- The home machine always dials. One WebSocket per box carries calls, every thread's events and the box's requests;
  bytes go over HTTP next to it, and each terminal a client follows has a socket of its own.
- After every wake and every drop the worker starts over: `state`, `wake` if something needs the box, the start command,
  `open_link`. So a new address, a new link token and programs that are gone need no special case.
- A box is created or woken only when something needs it (`Sandboxes::message_waits`, or `link(.., wake: true)`). The
  worker follows a box that was awake through drops, and leaves one that sleeps alone.
- The box daemon listens on `0.0.0.0`, because a service's private address may not reach a program on localhost. All of
  its routes need its token, except `/health`, `/box/busy`, which says only whether anything runs, and the push hook's,
  which has a secret of its own.
- The first identity a box daemon shows is pinned. Another one later, or one that another box has, is refused before
  anything is sent.
- Threads don't wait for each other. A thread that falls behind or fails loses its own stream and subscribes again from
  its last stored event; the reader goes on for the others.
- Falling asleep and being needed can happen together. The worker takes a sleep order before it clears `wanted`, and after
  the sleep it looks again whether a message or a request waits. So whoever asks in between wakes the box again.
- `stages::logged` writes when each part of bringing a box up began, how long it took and why it failed, without
  addresses: they can hold tokens. Use it for every new part.
- Waits are in `SandboxTiming`, so tests run on short ones.

A message goes through the home machine's queue, always: `threads.send` answers `queued: true`. It is offered to the box
under its own id on every new connection until the box's `turn_started` takes it out of the queue, so it runs once
wherever the connection ends. `place::Given` says who has a waiting message, and with that who may change or remove it.

A client's steer goes straight to the box. What this machine itself puts into a running turn (`place::steer`: messages of
other threads, results and questions of agents) is in the queue first and leaves it with the box's `message_steered`:

```text
queue here ── threads.steer ──┬─ the turn took it ──> message_steered ──> out of the queue, the sender reads "steered"
                              ├─ it can't ──> queue.add, an ordinary follow-up
                              └─ no answer ──> after the next connection's events: threads.steer again, by the same id
```

It is a follow-up from the start when the box isn't connected, or when the model or effort was changed since the running
turn got its message (`runs_as_chosen`): a box takes each steer for the user's and would restart the turn on the new one.

### Why not what was there

- `network/peers.rs` and its sessions take their authority from membership in the owner's network, and serve every
  `peer.*` method to the other side. A box must not be a member of anything.
- `network/relay.rs` passes a client's own device token to the target machine.
- `HistoryImported` (moving a thread) carries a summary in text, once. `remote_delegation.rs` follows only results.

What did fit is used: a box daemon is an ordinary daemon with ordinary methods and `events.subscribe`, attachments go
with `asset_push`, previews keep their ticket routes, and events go through the store's one append path.

**A lane of the box is never full of this machine's calls.** The box daemon takes 16 calls in a lane, 8 in the slow one
(`ws_lanes.rs`). `Link` sends 12 and 6 at most, and 2 at a time of the ones that tell a choice (`threads.update`), so an
answer to the box (`box.answer`, which waits for nobody) always finds room. A box daemon that asks its home machine for
something in the middle of a call would otherwise wait for an answer that its own calls keep out; so there it is a control
call. A call that is refused with `CAPACITY_EXCEEDED` never started: `Link` makes it again for up to a minute, and then it
counts as a lost connection, which every thread gets over by itself.

A thread's model, effort and permission mode go with its next message. A box that wakes hears them at once only for a
thread that works, or whose choice is another one than it was told last (`data.told` of the place).

### An older box daemon

A box sleeps with its memory, so its daemon outlives sleeps and updates of Kybern: `install` exchanges the program on the
disk, and the one that runs stays as old as the last start of the box. `renew.rs` replaces it.

```text
--box-start (the installed program) ── the daemon that runs is another file? ── nothing works there? ──> stop it, start this one
                                                                             └─ something does ──> it stays, BoxStarted.older
```

- **The installed program decides,** in the box, at every connection. That is new code also where the daemon is of a version
  that knows nothing of this. It compares the files, not versions, so a build that isn't released is replaced too.
- **Work** is an agent in a turn, one that waits for the user included, a terminal in use, an open preview, a background job
  or a save. It is looked for twice, a second apart, with no event in between. A daemon that doesn't say counts as working.
- **While something works,** the box goes on with the older daemon. A new thread is tried there, and most start: changes
  between the two are additive. One that fails in a way nobody can do anything about (`renew::may_be_its_age`) doesn't fail but
  waits, with the step `updating`, and is tried again on the new daemon. A failure that names something a person can do is
  shown as ever. So a change that an older daemon can't follow needs no case of its own, as long as the home machine
  notices that it wasn't done, as with skills that are still missing.
- **As soon as nothing works,** the worker connects again, which runs `--box-start`. The keeper looks for that after every
  save and twice a minute; when the box sees work that it doesn't, the next try waits longer, up to an hour.
- Idle threads go on as after a wake that lost its programs. The daemon is asked to end (SIGINT), so nothing it had written
  is lost, and events follow the same rules as after any other start.

## The forwarding rule

`sandbox/forward.rs`. `rpc::dispatch` asks `forward::answer` first, for every request. Each method has exactly one
route:

| Route | Meaning |
| --- | --- |
| `Home` | Answered here as for any thread: from the conversation, or not about a box. Never wakes one. |
| `Box` | The box answers, and is woken for it: somebody wants something done there. |
| `AwakeBox` | The box answers if it is awake. Otherwise the answer is the problem `sandbox_asleep`. |
| `Queue` | A waiting message: whoever has it changes it. |
| `Refuse` | Not possible in a sandbox: it would use this machine's files or accounts. |

A new method fails the test `every_method_has_one_route` until someone puts it in a list; until then it is refused for
sandbox threads. A forwarded method goes in the `forwarded!` list, which also reads the box's answer as the method's own
result type. What a client could use on this machine (terminal ids, preview tickets, task positions) is checked in
`accept`. HTTP routes for files, pictures and previews do the same in `sandbox/http.rs`; a client never learns the box's
address, and the home machine sets the security headers of what it passes on.

Some answers need both sides, and `forward()` has an arm for each: **Create pull request** (`sandbox/pull_request.rs`)
commits in the box, pushes by the rule under Pushing and runs `gh` at home; `git.status` gets its pull request from `gh` at
home; an artifact's page is read in the box and shown from here.

What is refused is offered nowhere. `packages/kybern-client/tests/sandbox-refused.json` says for each refused method which
files of the apps call it and what keeps a sandbox thread away from it. A test here holds its methods to `REFUSED`, and one
in the client's tests holds its callers to the apps' code, so a new refusal or a new caller has to be looked at.

## The screen

`crates/kybern-daemon/src/screen/`, `apps/gpuix/src/remote/`. The Desktop tab shows the screen of a box and lets a person
use it.

```text
web view ──loopback relay (another machine's page only)──> home daemon ──the box connection──> box daemon ──loopback──> screen-relay
   pictures, sound, state <──  /screen/<ticket>/stream, one WebSocket  ──> input, acknowledgements
```

- **`ThreadSandbox.screen`** says that the box has one: `shared` by its threads, or each agent session's `own` (t3os). Without
  it a client offers no Desktop. `display.rs` has the table of systems.
- **Any thread of the project** can show it, also one that runs on a computer: `SandboxListItem.screen` says which sandboxes
  have one, and the client asks for it by a thread that is in the sandbox (`remote/projectDesktops.ts`). One that the thread's own
  agents work in comes first, whatever its project. A sandbox no thread is in yet has none. Looking never wakes one.
  instabox's Xvnc redraws about twice a second while it has no viewer, so `awake.rs` is one, without pictures or input.
- **Tickets.** `sandbox.screen.open` (read) gives one to watch with; `sandbox.screen.control` (operate) lets that ticket use the
  mouse, the keyboard, the clipboard and drop files. The home daemon looks at it again every 2 seconds, so a revoked device
  or a closed thread stops seeing the screen. A ticket reaches the stream and `/file` and no other address or port of the box.
- **The engine** is [screen-relay](https://github.com/vercel-labs/screen-relay) 0.2.0. It links x264 (GPL), so it is never part of
  Kybern: the box fetches its source from npm the first time somebody looks, checks it against the SHA-512 in `engine.rs`, builds
  it (libraries come from the system's packages, never with an upgrade of the whole system; `CHANGES` has the two lines that
  are different in our build) and runs it as a program of its own, on loopback, with a secret of its own. It ends 60 seconds after the last person left. A new size needs a new engine,
  which the client only sees as a picture of another size.
- **Who has control** is `control.rs`, a value without a clock. A person watches while an agent uses the screen; the first
  click takes it and goes no further. It goes back when they hand it back, when their connection ends, or after a minute
  without input. Without an agent nothing about control is shown, and a person's input holds the screen just the same. The
  desktop app shows it in a pill at the bottom of the tab: what the agent does now, and Take over or Hand back (⌘. or Ctrl+.,
  which never reach the box while an agent uses the screen).
- **What agents use it with**: Kybern's own `kybern_computer_*` tools, the ones they have on a person's computer (`computer/`), so every
  harness gets them the way it gets the others, and `@Computer` works. `ComputerUse::in_sandbox` is what differs. It is the agent's own
  computer, so nobody is asked about an app, no setting turns it off, and it uses the real pointer, which browsers on Linux insist on. Behind the
  tools is the CuaDriver that the box came with (`computer/cua/sandbox.rs`), one for the box, started by the first call and stopped after
  ten minutes; in an instabox through instabox's wrapper. Kybern installs none. The set leaves out `help` and `note`, the `mode` and
  the `menu` step: 4 KB instead of 6, where CuaDriver's own 66 tools are 229 KB. An agent's calls run one after the other, because models send several at once
  and each tells what changed in the window. On Linux CuaDriver acts where an element was when the window was last read, and it lists the elements
  of all windows of an app for each of them, so the window is read again before a step that names an element, and the other windows' elements are left out. Where Codex and OpenCode have instabox's `computer-use`, it is switched off for the session, so nobody has two.

  | Box | The tools |
  | --- | --- |
  | instabox Standard and Android | yes |
  | Omarchy | no. instabox has no computer-use program for it, and CuaDriver can't aim at one window under Wayland |
  | t3os | no. It gives Claude Code and Codex its own `desktop` server, with a screen for each session |
  | Boat | only if the box daemon has a `DISPLAY` and the box has CuaDriver, which Kybern doesn't install |

- **One agent at a time** (`turns.rs`, a value without a clock). An agent that acts has the screen; the others wait for 45 seconds and
  are then told who has it. It is free when that agent's turn ends or after a minute without an action, and who waited first is next.
  A person comes before all of them, also between two steps of one call, and the agent that they interrupted goes on first. Who had to
  wait does nothing and looks again, because its picture is old; so does an action that it decided on before somebody else used the
  screen. Looking needs no turn, and opening a page needs no second look. Nothing of this is stored, so after a crash or a
  restart the screen is free. Claude Code says which call of the conversation a tool call is, so its subagents take turns too;
  their shell commands can't be told apart and count as the main agent's. They run in the background, and one lets go when its task ends.
- **Agents wait** (`hold.rs`): commands such as `xdotool` come first on the `PATH` of every session in a box as a script that asks
  the box daemon (`kybern screen-turn`), and does nothing and says why when it isn't their turn. instabox's own tools are held through
  its lock, and who takes control in instabox's viewer holds Kybern's agents too. A program that talks to X11 or the compositor itself,
  one that is called by its path, and a browser driven over its debugging port are **not** held.
- **The pill** names the agent of another thread by that thread's title. `State.agent.call` is what it does now, in the words of
  `screenAction` (`workRun.ts`), which never repeat what is typed.
- **Nothing piles up.** Every hop has one message in hand. The engine takes the next picture only when the client's
  acknowledgements say that the line is free, and always of what the screen shows then. Pictures have a connection of their own,
  so they never stand in front of a call in a queue here; they do share the line. Where the line carries much less than the
  engine expects, another engine starts slower (`Screen::slower`), down to 250 kbit/s.
- **Sleep.** Opening the tab never wakes a box, and an open tab doesn't keep one awake: only input counts as a sign of a person.
  `sandbox.wake` is the Wake button.
- **Never in the log:** what is typed, copied or shown.
- **The client** (`remote/stream/stream.ts` has the contract) is one page in a web view. It decodes with the web view's own decoder
  on macOS and Windows, and with `decoder/h264.wasm` on Linux and wherever the other one fails. It knows nothing of sandboxes.

`sandbox/tests/screen_lab.rs` runs a home machine and a box around a real display, for the desktop app to connect to. In a
sandbox, without `KYBERN_SCREEN_DISPLAY`, that is the sandbox's own.

## What a box may send

Three things reach the home machine, each through one gate:

1. **Events** of a thread, on that thread's subscription: `home_copy::judge` names every kind of event and says whether
   it is kept, skipped or refused. The project, title, pin, archive state, account and choices are the home machine's,
   so the box's own thread row is only read for its status. `Store::box_event_store` refuses an event that uses another
   thread's turn, message, approval or task id, and `touches_ours` one that would answer this machine's own card or
   change a message that this machine queued. Checkpoints hold object ids or are refused, and the agent's own
   conversation and turn ids are dropped, because git and agents here would get them later. Media is fetched by hash and kept only when its bytes match. Counts and
   sizes are bounded.
   What an event says stays the box's word after the thread went home. Code that gives a stored id, path or text to a
   program checks it there too: the functions of `kybern-git` refuse ids that aren't object ids.
2. **Answers** to requests the home machine made, read as the expected type.
3. **Requests** (`box.request`): `allow::answer` is the whole list. The thread has to be one the home machine placed in
   that box. `renew_sign_in` is described under Sign-ins, `push` under Pushing, `tool` and `mcp` under Tools and MCP
   servers in a box. Check there that everything `params` names belongs to that thread. From the box's side a request is
   `state.box_home.ask(thread_id, kind, params)`.

A refused event is logged and skipped, and the position moves on. A thread in a box can speak for the others in it; that
is the trust boundary, not a gap.

A title is made at home, from the message as it was written here, in an empty folder that is removed again.

## Box mode

`sandbox/box_mode.rs`: `kybernd --box-id <id> --box-root <work_dir>`, started by `kybernd --box-start …`, which prints
the port, token and identity.

- One project, the threads the home machine opens (`box.open`), and one client. No machine network, login item, update,
  title helper or session import. `box_mode::allows` lets through what the home machine forwards and
  nothing else, and the router has only the routes a thread needs. The addresses for the agents' tools answer only to
  programs in the box.
- The program is `<work_dir>/.kybern/bin/kybernd`; putting it there is part of preparing a box (2c). Its data is in
  `<work_dir>/.kybern/<box id>`. A copied box starts with a new id, so it makes a new identity and token and removes the
  data it was copied with.
- `box.open` expects the project at `projects/<name>` under `work_dir`. The first thread works there, on its branch
  `kybern/<thread id>`; a thread that joins gets a worktree.

## Getting a box ready

`sandbox/prepare.rs` decides what happens, at home; `fill.rs` does it in the box, one `BoxTask` at a time over
`box.prepare`; `project_files.rs` is what goes over the connection.

```text
worker: before_box ──> asks about env files (a card), and until the answer makes and copies nothing
        get_box ─────> copies the prepared box, or creates an empty one; then `wake`
        install ─────> the daemon of this version, downloaded by the box, checked against the published SHA-256
place:  before_open ─> project, skills, the thread's agent if it is missing, plugins, the thread's checkout with the user's work, env files
        after_open ──> the setup steps, or the agent is told to work them out
```

- **The project** goes up once as a git bundle, in pieces that go on after a broken connection, without a size limit. A
  public one is cloned from its origin, and only what is missing there comes from this machine. A new checkout brings only
  the commits and files the box lacks. The remote in the box has no login in its address.
- **The start** of a thread (`data.start` of its place) is captured when it asks for a box: the user's checkout with
  staged, changed and new files, or a commit of another branch.
- **Setup steps** belong to the project, for every service: `sandbox_projects` with an empty service. The first agent
  writes them to `<work_dir>/.kybern/setup.json`; they are shown as a card (`kybern_sandbox_setup`) and run nowhere
  before the user answers. A failed step is a notice in the thread, which opens all the same.
- **Agents** (`agent_apps.rs`): the driver says whether the thread's agent can run in the box. If not, the agent's own
  installer runs there, for that agent only and before any sign-in is sent: the official scripts for Claude Code, Codex,
  OpenCode, Antigravity (`agy`, into `~/.local/bin`; it updates itself from then on) and Oh My Pi (its prebuilt program,
  or from source with Bun, which it installs, where the box has no openssl to check the program's signature), Grok Build (version 2, into
  `~/.grok`), npm for Pi. Pi needs Node 22: a box without it gets a pinned one, checked against its SHA-256, in
  `~/.local/share/kybern/node`. A failure stops the thread with
  `sandbox_agent_not_installed` and the installer's output; the next message tries again. An agent that had to be
  installed is noted for the project, and its prepared box is made again with it, so copies have it.
- **Versions.** The box gets the version of the agent that this machine has, else the one Kybern was tested with. An older
  one in the box is updated before the agent starts, for the box's user only and beside the program that may still run;
  a newer one stays. An alias such as `opus` is resolved at home to the model it means here, so an older agent in the box
  can't make another one of it, and the thread shows the model that really runs. What the person chose decides, not what
  an earlier session ran on.
- **Settings of the agent** (`orchestrator/sandbox_settings.rs`) come with `box.open` and again when they change:
  compaction, the project's brief, and the variables that `travels` lists by name. Nothing else leaves: no credentials, no path
  or program of this machine, no gateway in its network, and a custom address only with an API key the user gave Kybern
  for sandboxes.
- **Files that setup steps create** are in the thread's checkout like any other. When git doesn't ignore them, they show
  up as the thread's changes: git, which agents use themselves, can't tell them apart. The instruction to the agent that
  writes the steps asks for steps that leave none.
- **Cards** of this machine (`orchestrator/sandbox_cards.rs`) have a nil `turn_id` and outlive a restart. Only the user
  answers them, never an agent or a box; a box's card with a `kybern_` name is refused.
- **A prepared box** is made from the committed repository, the approved steps, skills, agents and plugins, never from a box an
  agent used. `install::CLEAN` removes its daemon's data and env files the steps made, then `install::CHECK` looks for
  identities, logins and env files. One finding, or an answer that was cut short, and it is deleted. It is made again
  for other steps or after 7 days, after a thread started, and the old one serves until then. A failure is tried again
  after an hour.
- A copy runs the steps again only when its dependency files differ from the prepared box's, or in a worktree.
- **Sizes:** `sandboxes.sizes` lists every size the account can have, smallest first, with `default` on the usual one;
  `Thread.sandbox.size` is the id the box was asked for with. `get_box` passes the wanted size to a copy too.
- `KYBERN_BOX_DAEMON_URL` names another folder (`https://` or `file://`) with `kybern-<target>.tar.xz` and its
  `.sha256`, for a build that isn't released.

## Systems

A new box can run another system than the service's usual one where the service offers several. instabox does (`SYSTEMS` in
`services/instabox.rs`, a template each); Boat has one. `sandbox/systems.rs` has the rules.

| System | instabox template | What it needs from Kybern |
| --- | --- | --- |
| Standard | none named (`agent-browser`) | Nothing. It is a copy of the prepared box. |
| Omarchy (Arch) | `omarchy` | `tools.sh`: what is missing of git, curl, jq, unzip, xz and python3 from pacman, and pinned Node.js and gh. The agent's own installer. No agent sign-ins of the account: instabox's logins need the agents in the image. |
| t3os (Ubuntu) | `t3os` | `tools.sh`, which should find that nothing is missing |
| Android | `android` | Nothing. 4 CPUs and 8 GB at least ([instabox's guide](https://instabox.sh/docs/use-cases/android.md) says to use the default size or larger). |

| iPhone | none: a Mac the person saved | See "Macs for iPhones" below. |

- **Kept with the box:** `data.system` of its row, absent for the standard one, and `data.tools` once it has the tools. A thread
  whose box is gone gets one with the same system.
- **No mixing.** A box is used only for the system its row names (`systems::is`): joining by default, one made ahead, agents that
  name none. A request without a system is one for the standard system, never "any".
- **Made from nothing each time.** Only the standard system has a prepared box, since one of each would cost money while it
  sleeps. A project that only uses another system keeps none. These boxes start with `slow_start`.
- **Never a full upgrade** on Arch: packages come from the list in the image, and from a new list only when that one is out of date.
- **Setup steps** are one list for all of a project's boxes, written for Debian. On Omarchy the ones before the first that uses apt
  run, and the agent is told the rest, in the note that also says what the system is (`systems::told`). Its first agent isn't
  asked to work steps out, because they would fail in the project's other boxes.
- **Who can ask.** A chat offers those with `in_chats`; the New sandbox sheet all of them; an agent any of them
  (`kybern_agent_delegate`, `system`). The CLI has `--system`. The desktop remembers the last one for each project.
- **Refusals** in words a person can act on: `spec_not_allowed`, `template_not_allowed`, `template_limit` and `no_capacity` are
  `SizeNotAllowed`, `SystemNotAllowed`, `SystemLimit` and `NoCapacity`; the last is `NoPlace` where instabox says that trying again won't
  help. A size too small for the system is refused before anything is made.
- **Not every system holds threads** (`SandboxSystem::holds_threads`). An iPhone's doesn't.
- **On a real account:** `scripts/check-sandbox-systems.sh` takes each through a chat, sleep, wake and deletion.

### Macs for iPhones

What a person sees, and when a Mac runs, is in `docs/design/phones.md` ("An iPhone in a sandbox"). `sandbox/phone_host.rs` has the
rules and `services/instabox_macs.rs` the calls. The box is one without threads that keeps its `data.ahead` mark: `making` while its
Mac starts, `ready` while its phones can be used, `failed` with the reason. `data.price` is what it costs and `data.phones` what it
listed last.

- **From a snapshot.** instabox's own image has no Xcode, so the person saves a Mac with Xcode once. Of several, Kybern takes one whose
  name or description says Xcode, then the smaller size, then the newest. Without one, `sandbox_no_mac` says so, with a button to
  instabox's page. Reading them takes the scope `images:read`; a connection from before has to be made again.
- **By the minute, always.** `macPerMinute` goes with every create. `acceptMinimumLease`, which bills a day, and `queue`, with which a
  Mac could start hours later, are never sent.
- **Two ends.** Home stops it (`Use::is_needed`, looked at twice a minute). The service ends it `MAC_GUARD` (10 minutes,
  `maxRunMinutes`) after it was last asked for, whatever became of home. Home puts that off only while the Mac is needed, and every
  start sets it back first, since instabox keeps the last value over a stop.
- **None is lost at the service.** One whose create got no answer is looked for by its label: by the worker when it tries again, by
  `find_left` when it doesn't. What is found is stopped, and until then the guard holds.
- **The limit** counts an hour when one is made, as for any box, and holds while it runs too: once the month is spent, it stops.
- **Stopped, not paused:** instabox can't pause a Mac. A stop ends the billing and keeps the disk. One that nobody used for 14 days
  is deleted, as any box without threads.
- **Left alone** by what is for Linux, a project or a desktop: the screen and computer use, the prepared box, setup steps, skills, env
  files, sign-ins, git, saves, the activity probe, `tools.sh`, growing the disk, adopting one made elsewhere, the lists of sandboxes to
  join, `kybern_agent_delegate` and `--system`.

## Groups of repositories

A group (`ProjectKind::Group`) is one project: a box holds that group and nothing else. In the code every repository goes by its
**member path**, `""` for a single project and `"."` for the group folder's own repository, and `save::Repos` is either `One` or
`Group`. Nothing new is sent for a single project, so a box from before works with it.

- **There** the folder has the layout of the one at home. Each repository travels as a single project does, with its history and
  its uncommitted work. A thread has a folder with its own checkout of every repository, each on `kybern/<thread id>`.
- **Beside the repositories** (`group_git::sandbox_files`, `work_snapshot::loose_files`) go the files directly in the group's folder and
  its ordinary folders. No other git repository, linked worktree (`.git` as a file) or bare repository goes, at any depth, and none is
  looked into. The measure is the one for files outside git in a save: 50 MB and 5,000 files in all, the files directly in the folder
  first and then the smallest; folders such as `node_modules` and ones marked with `CACHEDIR.TAG` are passed over. Names of logins, keys
  and env files stay here (`leave_out.rs`). The thread names what stayed, but not the other repositories. When the group's folder is
  a member itself, its repository brings its own files, and only what the user chose for worktrees goes besides (`group_git::own_files`).
- **Env files** are asked about once for the project, and the card names the path from the group's folder. Beside the repositories no git
  says what is ignored, so there the name alone makes one (`provision::env_files_beside`).
- **Setup steps** are one list for the project. They run one after another, and only one thread's at a time in a box, so the work of
  two repositories never shares a small box's memory; the first agent is told to keep it so. A step for one repository begins with `cd <its path> &&`; it is left out while that
  repository is missing (`setup::without`).
- **Back home** every repository has its own branch, bundle and count. A save is one save: `Manifest.members` lists them all, and
  nothing is deleted before each part is in its repository. The files beside them come back into the thread's checkout only; for
  one that can start programs the project's own version is put there.
- **Pushes and pull requests** are decided per repository by its own origin, so one can be pushed by the agent and the next through
  the home machine. `github.pr.create_group` works as it does at home (`pull_request.rs`).
- **A repository that is missing at home** doesn't stop the others. The thread says which one isn't there. If it goes while the box has
  work for it, the box is kept until it is back.
- **Between machines** a group is matched by `shared::key_of`: `group:` and a digest of every member's path and repository. The same
  repositories at the same paths are the same group. One of them alone never is, and a group with a repository that has no identity
  keeps its settings to itself.

## Made ahead of time

`sandboxes.create` makes a box without a thread (`ahead.rs`): from the prepared one when that fits, else from nothing. It gets
the project, the approved setup steps and the agent that new threads use, then sleeps. It is an ordinary `sandbox_boxes` row without places, with its mark in
`data.ahead`.

- **Refused at once**, with a problem to act on: sandboxes are off, the service isn't connected or can't put a box to sleep, the
  size or name can't be had, the monthly limit is reached, or nobody decided yet about the project's env files at that service
  (`sandbox_env_files`; `sandboxes.project.get` has the files, `sandboxes.project.update` takes the answer).
- **Stages** (`SandboxAhead.stage`): `making` with `step` and `progress`, `ready`, `failed` with `problem`, `deleted`. A failed one sleeps as
  far as it came; `sandboxes.retry` goes on there. `sandboxes.delete` is for one without threads; with threads it is
  `sandbox.delete`, as for any other.
- **Who joins it.** A new thread of the project that names no sandbox (`box_id`), asks for no `new` one and chose no sign-in, and an agent
  whose caller named none. Of several it is the one used last. One that is on its way out, whose disk is nearly full, of another size
  than asked for, or where the agent can't sign in is passed over. A thread that comes while it is made waits for it.
- **Setup steps** nobody worked out yet are left to the first thread, as in any new box.
- **On the desktop** "New sandbox" on the Sandboxes page makes one (`sandboxes/NewSandbox.tsx`): on this computer when it has the
  project, else on a machine in reach that does (`sandboxes/projects.ts`). The Run on picker lists it under "Already in …" and takes it
  when a chat wants a sandbox and nobody picked one (`sandboxes/ahead.ts`). `sandboxes.list` has it with `ahead` until a thread is in it, and with the
  `problem` of a failed one.
- **How long.** With its first thread it lives by the rules of any box. One without threads is deleted 14 days after its last use. Using its
  phone counts.

## Agents that use sandboxes

`kybern_agent_delegate` has a third workspace, `sandbox` (`DelegationWorkspace::Sandbox`). The rules are in
`orchestrator/sandbox_agents.rs`; the daemon applies them, and the tool's text only describes them.

- **Which sandbox.** Without a name, all agents of one caller share one; the first joins one that was made ahead of time, if there is one. `sandbox: "heavy"` is a name of the caller's
  own: the first use makes the sandbox (`service`, `size`) and later calls with that name join it. An existing one is
  given by its id. The choice and the place are made under one lock (`Sandboxes.choosing`), so calls at the same time
  get the same new sandbox and can't pass a limit together.
- **Permission.** Per project `agents` is `ask`, `allowed` or `off`. With `ask`, the first use in a turn shows a card
  (`SANDBOX_AGENTS_TOOL`), which only the user can answer: for this turn and service, or for the project from then on. Nothing the
  agent says or reads counts, also not the user's message, because the daemon can't tell a request from a quote in it.
- **Limits** (`SandboxSettings.agents`): sandboxes made by agents that exist at once (5, over all projects, sleeping ones
  too), the most CPUs of a size they may pick (`max_cpus`, 16; a size without that fact is refused unless it is the usual
  one), and agents in sandboxes per thread (12, those they start themselves included).
  `max_active_children` counts only agents on this machine. `sandbox_may_spend` holds the monthly limit ("Cost, limit
  and recovery"). An agent's message to a thread whose sandbox sleeps wakes it, so it
  takes the project's permission too, unless the thread is its own child and `agents` isn't `off`.
- **Sign-ins.** `kybern_agent_capabilities` lists the agents that can run in a sandbox with the services where each could
  sign in (`providers[].signed_in_at`). When one starts or works without a sign-in, the person hears it too: a notice with
  the button in the thread at the top of the agents (`say_sign_in_missing`), once until that sign-in changes.
- **Results.** The branch `kybern/<thread id>` is in the caller's repository from the start and moves with every save, so
  it is there when the box sleeps or is gone. Base commit and diffstat are as for a worktree. When an agent is
  finished is the same everywhere ([delegated-agents.md](delegated-agents.md)); here its work must be saved too.
- **What clients draw.** `sandboxes.agents.get` and the notification `sandboxes.agents.changed` have the sandboxes, the
  number of running agents and the price per hour below a thread; `sandboxes.agents.stop` stops them all. The words, the
  grouping by sandbox and the two cards are in `packages/kybern-client/src/sandboxAgents.ts`. The desktop has the line in the
  composer's tray (`sandboxes/agents.ts`, `requests/ComposerTray.tsx`), the phone at the end of the conversation and on top of
  the Agents sheet (`src/features/SandboxAgents.tsx`). "Stop all" doesn't ask first, because the daemon saves the work.

## Tools and MCP servers in a box

An agent in a box sees the tools of `allow::TOOLS` (`orchestrator/box_tools.rs` has their text). The box's daemon does
what is about its own files and asks the home machine for the rest; the home machine runs the tool for its own record of
the thread, under that thread's permission mode (`orchestrator/sandbox_tools.rs`).

- **Calls** (`calls.rs`). A question can wait longer than a connection lasts. The box gives a call an id and asks again
  until there is an answer; the home machine runs each id once. Calls are counted per box and kind: 300 a minute, and per
  hour 120 changes, 40 questions and 60 pages.
- **Desk.** While a turn runs in a box, a session without an agent stands in for it at home. It holds the questions that
  tools ask. It closes with the turn, and when the box sleeps, is gone, or the thread is archived. The cards are marked in
  `meta` (`home_card:…`), so an answer to them isn't sent to the box, which doesn't know them.
- **Arguments** are read as if an attacker wrote them. No path is opened at home: the box puts a page's pictures into
  the page, writes a secret into its own file, and finds the page to preview. Only loopback addresses and paths of the
  box can be previewed. Notes and tasks are those of the thread's project, and the thread's own note.
- **Chips** (`chips.rs`). A message goes to the box with the notes and tasks it names written out as at home. A skill is
  named by where it is (`kybern://skill/home/…`, `…/project/…`), so the box finds its own copy. What a box can't have, such as
  another thread or the computer, is said in words. The conversation keeps what the person wrote.
- **Pages** (`orchestrator/browser_open.rs`). A program that opens a page asks home, which shows the address as a card.
  Only `http` and `https` addresses on the internet, without a login in them; nothing opens before the person's tap. A
  sign-in page that sends the browser back to `localhost` reaches the program in that thread's box over the box's own
  connection (`box.redirect`): only the port and path the card's address named, with its `state`, and once per page. There is
  no password card, because a box's user runs `sudo` without one.
- **HTML previews** (`visuals/preview.rs`) use the Chromium or Chrome the box has. Without one that works, the preview
  waits up to 40 seconds for the download, which goes on in the background.
- **Agents in a box** can start agents in the same box only. The home machine makes the thread, with at most the
  caller's permissions and under the same limits. A child starts from a commit of the caller's files.
  A harness brings its sign-in into the box, so an agent may only start those that somebody outside started a thread with
  in this box, or any when the project's `agents` is `allowed` (`agents_for_boxed`).
- **Pull requests:** `kybern_pull_request_create` pushes the thread's own branch by the rule under Pushing and runs `gh`
  at home. It asks first unless the thread is in Auto or Full access. One that the agent opened itself is found after the
  turn from the commands it ran, and counts only for the project's own repository (`link_sandbox_pull_requests`).
- **MCP servers** (`mcp_gateway/boxed.rs`). The box gets the names. Each request goes home, where the thread's servers
  are looked up again and the credentials are added. Servers can't ask the agent for anything back, and there is no open
  stream. A box can call them without the user, so a program on the home machine, or an address in its network, is only
  offered when `McpServer.in_sandboxes` is `true`, and such a program works in the project's own folder at home; servers on the internet are, unless it is `false`. A name is looked
  up again for each connection of such a server, which only goes to a public address (`internet_client`). Servers of other
  machines aren't offered. New servers appear in the agent's next session.
- **Antigravity** has no per-session MCP list, so the box daemon adds its one `kybern` entry to the box's `agy` as at home
  (`antigravity_mcp.rs`). It runs `kybern mcp-bridge`, the CLI the box installs beside `kybernd` from the same archive, and
  the bridge forwards to the box daemon's gateway, which takes the calls home like any other agent's. A box installed
  before the CLI came along gets it with the next Kybern version; until then Antigravity runs there without Kybern's
  tools and the thread says so.

## Testing with the fake service

`sandbox/fake.rs`, used by `sandbox/tests.rs`. Tests are clients of the home machine, and each box is a real daemon in
box mode.

- `World::new()` has a home machine with the fake service connected, and a project that is in every box
  (`FakeService::image()` is what a new box has on its disk). `Cluster::alone` needs no loopback aliases, so these tests
  run on macOS too.
- A message is a script for the agent, one step in each line: `say`, `write`, `picture`, `ask`, `wait <gate>`, `fail`,
  `runs <command> => <what it prints>`.
- `fail(op, kind)` for one call to the service, `breaks(op, kind)` for all of them, and `calls(op)`; `falls_asleep`,
  `loses` and `set_capabilities` for what a service does by itself. `hold(op)` keeps a call from ending,
  `lose_answer(op)` does it and says nothing, `miss_deletion` says a box is deleted that isn't, and `stranger(label)`
  adds a box of somebody else.
- Every stop of a fake box is a kill: no code of its daemon runs afterwards. `daemon_dies` kills it in a box that stays
  awake, and `has_written` makes the next kill put the box's disk back to that moment.
- `has_no_agents(installer)`: boxes come without agents, and every download gives this script (`None`: it fails). `run`
  starts the box daemon in this process and really runs any other command.
- `wire(box_id)`: `cut()`, `cut_after(bytes)`, `refuse(true)`, and `tamper(|frame| …)` for a box that lies.
- `woken_elsewhere(id, since)`: somebody wakes a box at the service. `visited(box_id, seconds_ago)`: what its daemon says of a
  person there, instead of looking at the machine that runs the tests.
- `is_updated(box_id)`: another program is installed than the daemon that runs, which then ignores what 0.36.0-dev.1 didn't
  know. With `programs_survive_sleep` it lives on through a sleep.
- `probe(box_id)` and `is_busy(box_id, at)`: what the service hears from the box's probe, which really runs, and whether it
  leaves the box awake. Off until a test sets `activity_probe`.
- `saves_mac(true)`: the account has a saved Mac with Xcode, and its boxes run `phones::pretend`. The fake ends one whose guard ran out
  and fails a test that leases one or grows its disk. `running()` counts the boxes that run; `mac_without_ios` has no simulators.
- `same_as_box(thread)` compares the whole conversation on both sides. Use it at the end of a test that loses something.
- Each box has a `work_dir` of its own here, unlike at a real service. Don't put it in anything that is copied.

## Sign-ins

`crates/kybern-daemon/src/sandbox/sign_in.rs`. An agent uses the sign-in that the user has at the sandbox service itself.
Where there is none, it uses Kybern's own: the user signs in to an agent once, and every box on every service can use
that. Kybern's are apart from the user's accounts: making, using or removing one changes no normal login.

Which one is used is decided for each agent (`sandbox.sign_ins.prefer`): `automatic` is the rule above, and `kybern` never
uses the service's.

### One of two, for one sandbox

Somebody who is signed in to an agent both at the service and in Kybern can choose for a new sandbox
(`SandboxRequest.sign_in`: `service` or `kybern`, feature `sandbox.sign_in_choice.v1`; `kybern new --sign-in`).

- **The picker has two rows for such an agent**, one per sign-in, told apart by the service's mark and Kybern's, and by
  words for a screen reader and in the tooltip. The one the settings would use is chosen. Only a row the user picked is
  sent. It counts for that one new thread and is never remembered. The rules are `sandboxSignInRows`
  (`packages/kybern-client/src/sandboxAgentChoice.ts`).
- **Two rows need proof:** Kybern's works, and `service_has` is `true`. instabox tells nothing, so there the second row
  appears once a sandbox has shown that the account has that agent. Where the GitHub switch keeps the service's sign-ins
  out, there is one row.
- **It stays with the box and its threads** (`sandbox_boxes.data.sign_in_from`, by agent, and `ThreadSandbox.sign_in`) and
  comes before the setting: in later turns, after a sleep, for a thread that joins, and in the box a thread gets when its
  last one is gone. Joining a box takes no choice; `threads.create` refuses one.
- **The other never takes over by itself.** When the chosen one ended or the service doesn't have it, the thread says so
  with the problem below, and no box is made if there is none yet. "Use Kybern's sign-in" is the answer, and from then on
  Kybern's is what this box and its threads chose.
- **Agents don't choose.** A thread that `kybern_agent_delegate` starts follows the settings, or the box it joins.
- **Models** are kept for each sign-in (`SandboxSignIn.models_by`), as two accounts can have different ones.

### Kybern's own

| What | Comes from | A box gets |
| --- | --- | --- |
| Claude Code | `claude setup-token`, made here or pasted, or an API key. Never the normal login: each renewal of that one ends every copy of it. | The token, for Claude Code only |
| Codex | The ChatGPT account of the home machine, or an OpenAI API key | An access token that ends by itself. What renews it stays at home. A key goes to the app-server over its own connection and is kept in memory (`cli_auth_credentials_store="ephemeral"`), so no command Codex runs has it in its environment. |
| Grok Build, OpenCode, Pi, Oh My Pi | An API key. Grok Build takes a Cursor, a `grok_` and an `xai-` key. For OpenCode also the one of its own service (`OPENCODE_API_KEY`). | The key |
| Antigravity | A Google sign-in made for sandboxes with `agy login --no-browser`, or a Gemini API key (AI Studio). Never the normal login or an account's. | The Google sign-in as `agy` saved it, in a file and with what renews it (below), so it has the account's own models and plan. A key: `KYBERN_ANTIGRAVITY_KEY_LOGIN=1` so `agy` uses it (`authenticate` with `gemini-api-key` on ACP, `--settings {"modelProvider":"gemini"}` for `-p`), with the Gemini API's models, paid by the key. |
| GitHub | The home machine's `gh` login, or a pasted token | The token, for the host of the project's origin |

- **At home** they are sealed in the secret store. The agents' are shared between the user's own machines; the newest
  change wins. A `gh` login is read when it is needed and stored nowhere else.
- **On the way** they go over the private link with `box.sign_in` (one agent) and `box.git` (git identity and GitHub),
  each time the home machine connects and when one changes. Never as an argument or in a file on the way. A thread whose agent has
  none keeps its messages at home and says so; they go when the user signs in.
- **In the box** they stay in the box daemon's memory, except Antigravity's Google sign-in (below). An agent process gets the sign-in of its own agent and no other;
  terminals get the GitHub login. Events are searched for them, so one that an agent prints isn't stored.
- **Again:** a box asks with `renew_sign_in`. It is answered only for the agent of a thread that the home machine's own
  records place in that box and that isn't archived, at most six times in ten minutes for each agent. It can't choose
  the account. When the last thread of an agent is archived, the box is told to forget its sign-in.
- **A pasted setup token** is known by its form, however it was copied: wrapped, with spaces, or as the whole `export`
  line. No call says whether it works without using the plan, so only the form is checked, and its end date is unknown
  until a box is refused with it.
- **Preparing and saving** never ask for a sign-in, so none is in a prepared box or in what is saved home.
- **Missing or refused** ones are a problem with a button (`sandbox_agent_signed_out`, `sandbox_github`). Without a
  GitHub login a box starts all the same, and pushes go through the home machine.

### Antigravity with Google

`sign_in/flow.rs`, `sign_in/google.rs`, `kybern-drivers/src/antigravity/google_login.rs`. Feature
`sandbox.google_sign_in.v1`: without it a client offers the key only.

- **At home** `agy login --no-browser` (1.5.28 or newer) runs in a home folder of its own under `<data dir>/run/`, which is
  deleted when it ends, however it ends, and at the next start of the daemon. Kybern shows its page, and the person pastes
  the code or the whole address it ends at. `agy` takes one code per page, so a refused one starts it again with a new
  page. It then asks for a plan: the only one is taken, several are shown (`choosing`,
  `sandbox.sign_ins.choose_plan`). What it saved is sealed as one record.
- **To the user's machines** it goes like the others, but not to one without the feature, which keeps what it had.
- **In a box** `agy` reads it from `~/.gemini/antigravity-cli/antigravity-oauth-token-unified` (and needs the empty
  `…-session` beside it), with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`. Both are readable for the box's user only. They are
  written when an Antigravity session starts and removed when the last Antigravity thread in the box is archived, when it
  changes to a key, and when the user signs out. `sandbox_boxes.data.google_given` remembers that a box has one, so it is
  also removed after a sleep. `leave_out.rs` and the check of a prepared box know the names.
- **Renewal** happens in the box: every `agy` renews the access token for itself, each hour, and saves it to that file.
  What renews it normally stays the same (Google's documentation; not proved with a real account). If Google hands out
  another one, `agy` saves that too, so home asks after each Antigravity turn and when it connects (`box.sign_in_now`,
  which answers only when it is another one).
- **A box can lie.** One that put its own account in would read what all other boxes do with it. So home takes another
  sign-in only after its own `agy` renewed it, in a home folder of its own, and Google said that it belongs to the same
  address. Everything but the token stays as it was at home.
- **Refused or revoked:** `agy` says the same when Google refuses and when it can't be reached, so the record isn't marked
  as ended. The turn fails with Sign in again.

### The service's own

`sign_in/at_service.rs`. Kybern never sees one of these, only which agents there are.

- **A new box asks for every agent** that the service has connected, Kybern can run and is on `automatic`, not only for
  the first thread's: they can't be added later, and other threads can join. **So every agent in that box can use all of
  those accounts.**
- **Which there are** is what the service says. instabox tells a key nothing, except that a key whose `me.org` is a
  shared workspace (`kind: workspace`) can use none. `orgId` alone doesn't say that: a key made in the person's own org
  (as the browser approval makes one) names it too, and acts as the person. Without `org` (older servers) it is unknown.
  Boat tells a key with `account.admin`. When nobody can say, the service's are tried, and a refusal's code and message
  are logged. A service's "none" stops counting as soon as it says it can't tell, and a box that has a sign-in proves it
  whatever the service said. instabox refuses a box with one
  that is missing and doesn't say which, so fewer are asked for until it agrees, seven calls at most. A Boat box is
  looked into before its daemon starts: the look prints the names of agents and nothing else. What was seen counts for a
  day (`sandbox_services.data.sign_ins`), so somebody without any there keeps the fast start.
- **In a box** what it has stays with it (`sandbox_boxes.data.service_sign_ins`). An agent that isn't among them uses
  Kybern's. When there is neither, `threads.create` refuses to join before the thread exists, and a new box isn't made for
  an agent that nobody signed in to.
- **The agent process** keeps the variables and files the service put there, untouched. They are blanked for an agent that
  uses Kybern's.
- **Refused in a turn:** the thread says that the sign-in at that service ended. Kybern's never takes over by itself in a
  conversation; the button's `params.prefer` says that it means `sandbox.sign_ins.prefer`, and signing in to Kybern after
  the refusal counts as the choice too. When a thread's next box signs in another way than its last, the thread says so.
- **It starts slower:** such a box is no copy of the prepared one, so the project goes up and the approved steps run at
  once in the new box. `SandboxServiceInfo.start` says it before, `ThreadSandbox.slow_start` while it starts.
- **At Boat it is all or nothing** (`Capabilities::sign_ins_bring_others`): a box with the account's agent sign-ins also
  has its other variables and its GitHub login. So where the user turned the GitHub login off, for all sandboxes or for the
  project, such a service is asked for none and agents use Kybern's. When Kybern has none either, no box is made, and the
  problem names that switch.
- **"Always Kybern's" is about what an agent uses**, not about what is in the box. At Boat, a box made with the service's
  sign-ins for another agent has this agent's too. Its process gets Kybern's, with the service's variables blanked, but a
  login file that the service wrote stays, and other processes in the box can read it. Only when every agent is on
  `kybern`, or GitHub is off, does a box there have none.
- **Turning GitHub off counts for new boxes.** One that was made with the service's sign-ins keeps what it was given,
  also for a thread that joins it later, until it is deleted.

### What this doesn't do

- **The box is the boundary.** Every process in a box can read the others, so whoever controls one thread there can get
  what the others in that box were given.
- **What was handed out can't be taken back by Kybern.** Turning a sign-in off, removing it or deleting the box stops new
  use. A running program keeps its environment, and one in the box may have copied a token. The Claude token, an API key
  and a GitHub token work until they are revoked where they were made. Antigravity's Google sign-in too, and it renews
  itself: a program that copied it has the account's Antigravity until the user removes Antigravity's access in their
  Google account, which can sign out their normal `agy` as well.
- **An agent that wants to hide a token in its output can.** The search in events is against accidents. The agents'
  programs also keep their own logs in the box, which Kybern doesn't change, and a terminal shows what is typed in it.

## What each later task owns

Files are under `crates/kybern-daemon/src/sandbox/` unless a path is given. `mod.rs`, `service.rs` and everything for
the connection, forwarding, home copy, box mode and the fake service belong to the foundation: change them in small,
separate commits.

- **2a, service adapters:** `services/` (`mod.rs`, `instabox.rs`, `boat.rs`, `browser.rs`). Implement `SandboxServiceKind`; own the
  connect and disconnect methods, `sandbox_services` and the `sandbox.service.*` secrets.
- **2b, save, restore, sleep, delete, push:** `renew.rs`, `keep.rs`, `life.rs`, `save.rs`, `leave_out.rs`, `runs_programs.rs`, `box_work.rs`,
  `push.rs`, `box_push.rs`, `probe.rs`, `patrol.rs`, `visitor.rs`, `orchestrator/sandbox_moves.rs`, `crates/kybern-git/src/work_snapshot.rs` and `file_set.rs`.
  Owns the stages `saving` and `deleted`, the idle and deletion timers and `keep_awake`.
- **2c, prepared boxes, setup, env files, skills:** `prepare.rs`, `fill.rs`, `install.rs`, `setup.rs`, `skills.rs`,
  `project.rs`, `project_files.rs`, `sizes.rs`. Owns `sandbox_prepared` and `sandbox_projects`, and the steps
  `copying_project` and `setting_up`.
- **Groups and boxes made ahead:** `ahead.rs`, `pull_request.rs`, `group_tests.rs`, `ahead_tests.rs`.
- **2d, agent sign-in:** `sign_in.rs`, `crates/kybern-drivers/src/claude_setup_token.rs`. Owns the `sandbox.sign_in.*`
  secrets and the step `signing_in`. Secrets go in through a command's `stdin` or a new `box.*` method, never
  through `box.open`.
- **3e, desktop:** `apps/gpuix/src/sandboxes/`, plus wording in `packages/kybern-client/src/sandboxes.ts`. Show files
  under `ThreadSandbox.checkout`, not `Thread.cwd`, and open previews by the returned `path` and `ticket` even on this
  machine. Give the pages of a sandbox a cookie store or a host name of their own: a browser shares cookies between every
  port of `127.0.0.1`, so a page in a box would otherwise get, and could set, the cookies of other previews.
- **3f, delegation, tools and MCP:** `calls.rs`, the arms for tools and MCP in `allow.rs`, `mcp_gateway/boxed.rs`,
  `orchestrator/sandbox_agents.rs`, `sandbox_tools.rs` and `box_tools.rs`. Still open: note and task mentions in a
  message, and threads of their own for the harness's own subagents in a box.
- **3g, cost, limit, problems:** `cost.rs`, `recover.rs`, and the sandbox subjects in
  `packages/kybern-client/src/problems.ts`.
- **3h, phone:** `apps/mobile/src/features/`, using the wording from `packages/kybern-client/src/sandboxes.ts`.
- **The screen:** `crates/kybern-daemon/src/screen/`, `sandbox/tests/screen_lab.rs`, `apps/gpuix/src/remote/desktops.ts` and
  `apps/gpuix/src/remote/stream/`.
