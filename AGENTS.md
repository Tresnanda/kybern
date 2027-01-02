# kybern

Rust workspace: a daemon (`kybernd`) that drives coding agents, the Kybern
GPUIX desktop client (React on GPUI through Bun, on macOS, Windows and Linux),
a CLI, and an Expo mobile client. The Tauri desktop app that preceded GPUIX
was removed after 0.18.0 (issue #113). Read `docs/architecture.md`
for how the pieces fit and `docs/design.md` for the desktop design rules
before touching UI.

## Layout

| Path | What |
| --- | --- |
| `crates/kybern-protocol` | Wire types. Every RPC method lives in `methods.rs` with its scope. `kybern-schema` bin dumps JSON Schema. `process.rs` is the one `NoWindow` helper (Windows `CREATE_NO_WINDOW`) that daemon, driver and git children use; wrap background `Command::new(..)` with `.no_window()`, never the terminal PTY. Its `write_executable` writes a program the process starts next (every test fixture script): a plain write can leave the file busy (Linux ETXTBSY) for a sibling thread's forked child. |
| `crates/kybern-store` | SQLite. Migrations are the array in `schema.rs`; append a new entry, never edit an old one. `projection.rs` folds events into transcripts. `media.rs` is the one boundary that moves base64 media above 16 KB out of every event into `assets/<sha256>` (a `MediaRef`: `{"kybern_media": …}` in tool results, a `media` part in messages, `ImageReceived.media`); clients read both that and the old inline shape, and anything handed back to a provider is inlined again. `storage.rs`: page reads take large tool results as stubs (`event_output_stubs`), the resumable rewrite of old rows, the sweep of unreferenced files, `storage.stats` and the `VACUUM INTO` compaction behind Settings → Storage. `kept_images.rs`: copies of the pictures replies show, by thread and reference (2 GiB in all, oldest first out); the daemon's `kept_images.rs` makes them when a message completes or a client is served one, and `GET /threads/{id}/image` answers with them once the live file is gone. |
| `crates/kybern-git` | Snapshots, diffs, worktrees via the `git` CLI. |
| `crates/kybern-drivers` | One module per agent: `claude`, `codex`, `opencode`, `pi` (also omp), `grok` (Grok Build, kind `cursor` since Cursor was renamed: ACP over `grok agent stdio`, version 2; `grok-build` is read as the same kind and never written; `cursor/` only keeps `cursor-sdk:` threads running on Cursor's SDK, see its README), `antigravity` (`agy`: one process per turn, Full access only; Kybern tools through the one global `kybern` MCP entry (`kybern mcp-bridge`, `antigravity_mcp.rs`, setting `antigravity.kybern_tools`); the daemon rules are in `orchestrator/antigravity_rules.rs`). All implement `AgentDriver` + `AgentSession` from `lib.rs`. `sessions/` reads saved native sessions without running anything; `SessionReader` (`AgentDriver::open_session_reader`) keeps one helper process (Codex app-server, `opencode serve`, Cursor sidecar) open across many list/read calls for scans and bulk imports. `claude_plugin.rs` embeds `claude-plugin/` (a Claude Code plugin whose `tool.describe` hook lists Artifact, Workflow and other rarely used built-in tools behind ToolSearch, about 17,000 tokens less per request), writes it to `<data dir>/cache/claude-plugin/<hash>/` and passes `--plugin-dir` to Claude Code 2.1.286 and newer (`KYBERN_CLAUDE_TOOL_PLUGIN=0` turns it off); `latest.rs` classifies how a harness was installed (resolving the binary's symlinks: native, standalone, script, npm, Homebrew) and names the public feed of its newest version, with the parsers and the version comparison; the daemon's `harness_updates.rs` asks those feeds once a day behind its `LatestFeed` seam (`KYBERN_HARNESS_FEED_FAKE=<fixture.json>` for a scratch daemon) and `harness_updates.run_all` / `peer.harness_updates.run` update harnesses on every machine; `claude_context.rs` gives a delegated Claude child `CLAUDE_CODE_PROMPT_CACHE_TTL` from the user's `subagentPromptCacheTtl` unless the account sets one. |
| `crates/kybern` | The shipped package: `kybernd` and `kybern` binaries as thin wrappers over the two library crates below. |
| `crates/kybern-daemon` | `lib.rs` (axum), `ws.rs` (auth, subscriptions), `ws_lanes.rs` (calls in flight per connection: control, standard and slow lanes with their own permits, a short wait for a permit that never blocks the socket reader, `codes::CAPACITY_EXCEEDED` for a call that did not start, and the ledger that names who holds permits; `packages/kybern-client/src/callLanes.ts` mirrors its method lists and a test keeps them equal), `ws_deflate.rs` (permessage-deflate on the client `/ws` socket when a client offers it, under tungstenite, which has none; loopback clients, machine sessions, the relay and preview proxies stay plain; `KYBERN_WS_DEFLATE=0` turns it off, `all` includes loopback), `rpc.rs` (dispatch), `orchestrator.rs` (threads, turns, approvals, checkpoints; `orchestrator/agent_items.rs` is the agents' Notes and Tasks tools: agents fully edit only what they created, never close tasks, ask `kybern_notes_tasks` consent outside Full access/Auto, and file at most 10 tasks a turn; `orchestrator/lead.rs` makes a project's Coordinator an Orchestrator V2 lead thread: lead instructions, read-only tool restrictions, brief and notes index, harness switch; `orchestrator/secret_request.rs` and `secrets.rs` are the `kybern_request_secret` tool and the redacted write of its answer to a git-ignored env file; `secrets.target` and `secrets.store` reuse the file rules for a key pasted into the composer, refuse tracked files and can add the file to `.gitignore`), `pick.rs` and `orchestrator/pick_request.rs` (`kybern_request_pick`: a card asking the user to point at a Preview or visual element, file, folder, image or window; the answer is re-bounded into plain fields), `chips.rs` (`kybern://secret/…` and `kybern://anchor/…` composer chips expand in the provider's copy only), `terminal.rs`, `files.rs` (`files_outside.rs`: `threads.files.outside` lets the desktop on the daemon's machine open a linked file outside a workspace read-only, once or by folder, in the preview grant list; other clients open only allowed folders, and nothing writes), `github.rs`, `http.rs`, `access.rs`, `settings.rs`, `cursor_setup.rs` (answers `cursor.status`/`cursor.setup` for clients from before Cursor became Grok Build), `one_grok_build.rs` (joins the old `grok-build` entry of `settings.json` into `cursor` and keeps it in the file for an older Kybern), `session_import.rs` (first-run `sessions.scan_projects` / `sessions.import_all`: scans every harness account concurrently, groups sessions by git root, imports under that root's project with the session's own `updated_at`; one `SessionReader` per harness account per job, jobs outlive the client and count as daemon activity; notifications `sessions.scan.changed`, `sessions.import.progress`, `sessions.import.finished`), accounts across machines (one identity per `<kind>:<email>`, storage per machine; spec in the 0.27.0 release PR description): `accounts_shared.rs` (the shared names, colours, defaults and project choices mapped onto each machine's own settings, plus the first-run migration), `network/accounts_sync.rs` (`peer.accounts.sync` and each machine's `holdings:` register), `accounts_offers.rs` (`accounts.offers`: always-on, new machine, terminal login, migration clash), `network/online.rs` (`online_ratio_7d`), `login_handoff.rs` (Authorize-only sign-in: the desktop's daemon catches a loopback redirect and forwards path and query to the CLI waiting on another machine), `orchestrator/account_switch.rs` (the suggestion at a limit, one-tap switch, waiting for the own reset; never an automatic switch, which provider terms forbid; Claude/Codex accounts share conversations), `settle/` (cleanup when a thread settles, #297: archived, or in Older, which the desktop calls Done; every agent session and thread terminal carries `KYBERN_THREAD_ID`, so `procs.rs` finds what a thread left running from the process environment (Linux `/proc`, macOS `KERN_PROCARGS2`; nothing on Windows) and stops it SIGTERM then SIGKILL; `build_output.rs` measures worktrees and removes only git-ignored, untracked build folders no process holds open; `cleanup.*` methods, `kybern cleanup`), `usage.rs` (account plan limits: one cache fed by turn-free live reads and turn reports, pushed as `usage.limits.changed`), `computer/` (computer use), `network/` (the machine network, design in `docs/design/machine-network.md`: `keys`/`ops`/`membership` are identity and the signed membership set; `tailscale` is the CLI/fake seam, `KYBERN_TAILSCALE_FAKE=<fixture.json>` plays a tailnet; `well_known` is the signed identity endpoint, `session` the handshake and grants, `peers` the dial rule, heartbeat and backoff worker, `relay` the multiplexed relay; `join` the offers (auto, found, code, migrate, merge) and the discovery pass that joins same-user machines, `removal` removal and its side effects, `manage` pause/rename/policy/switch/rejoin, `client_grant` the one-pairing-every-machine tokens and device revoke fan-out, `status` and `doctor` what `network.status`/`network.doctor` report, and `kybern machines …` is `crates/kybern-cli/src/machines.rs`; the in-process multi-daemon harness is `network/harness.rs`, process tests are `tests/network/`), `login_service/` ("Keep this machine reachable", ADE-119: the per-user login item a networked daemon registers (Task Scheduler via `conhost --headless`, LaunchAgent, systemd user unit or XDG autostart) behind the `ServiceManager` seam, which is inert outside a real `kybernd`; `network/wake_watch.rs` cuts the reconnect backoff short after sleep and tailnet changes), `agent_guide.rs` (the "Working in Kybern" guide every session receives, rendered from its tools and byte-stable for prompt caching; wording changes bump `GUIDE_VERSION` and the golden file; the `tell_agents_about_kybern` setting turns it off). |
| `crates/kybern-daemon/src/screen/` | The screen of a sandbox (`docs/design/sandboxes.md`, "The screen"): `engine.rs` fetches, checks, builds and runs screen-relay inside the box (it links x264, GPL: never link or bundle it), `control.rs` who has the mouse, `turns.rs` which agent's turn it is, `hold.rs` making shell commands wait (`kybern screen-turn`), `display.rs` and `x11.rs` which screen and its pointer, `files.rs` dropped files, `wire.rs` the engine's messages. The home daemon's side is `sandbox/http.rs`. The ignored test `screen_lab` (env in `sandbox/tests/screen_lab.rs`) serves a real display to the desktop app. |
| `crates/kybern-daemon/src/connect/` | Kybern Connect (`docs/design/connect.md`): `account.rs` (sign-in, who gets in, removal, offers between members, `connect.*`; approvals and tokens belong to an `Entry::pass`, never to a bare id), `directory.rs` (what of the service's list this machine believes), `api.rs` (signed calls); the encrypted channel: `link.rs` (this machine's one socket to the service), `host.rs` (what a peer may reach), `dial.rs` (this machine as a peer), `noise.rs`, `frames.rs`, `channel.rs`. The channel asks the account side through the `Accounts` trait, and hears of removals through `LinkControl`. `KYBERN_CONNECT_URL` names another service for tests. |
| `crates/kybern-daemon/src/phones/` | iPhone simulators, Android emulators and phones on a cable, for the Phone panel and agents (`docs/design/phones.md`): `sdk.rs` lists them with the tools that are there, `install.rs` fetches the pinned helpers (`helpers.json`, written by `scripts/phones/pin.mjs`), `hub.rs` runs Expo's Device Hub on loopback, `stream.rs` is the picture, `steer.rs` and `scrcpy.rs` are what a person does, `agent.rs` and `commands.rs` the `kybern_phone_*` tools, `boxes.rs` the phones of Android sandboxes (those of iPhone sandboxes, and when their Mac runs, are `sandbox/phone_host.rs`). Which machine a tool call runs on is `orchestrator/phone_tools.rs`, whether agents may use phones is asked in `phone_permission.rs`, and a sandbox for a new phone in `phone_sandboxes.rs`. `pretend.rs` is a Mac for tests. |
| `crates/kybern-daemon/src/previews/` | In-app browser preview. `tickets.rs` (in-memory, sliding 30 min, 12 h cap, 64 max, revoked with the thread/device), `files.rs` (`/preview-files/{ticket}/{*path}`: canonical root, no dotfiles or symlink escapes, nosniff, sandbox CSP without allow-same-origin, `bridge.js` injected into HTML), `mod.rs` (`previews.open`: classification, roots, persisted folder grants that can never cover `/`, home, system folders; `is_local_or_private_host`), `probe.rs`, `discovery.rs` (lsof, /proc or common ports, 2 s shared cache), `proxy.rs` (`/preview-proxy/{ticket}` with WebSocket, loopback and private addresses only; strips X-Frame-Options and `frame-ancestors`, forwards the app's own cookies). GPUIX's `src/preview/relay.ts` gives relayed pages their own loopback origin. |
| `crates/kybern-daemon/src/mcp_gateway/` | The MCP gateway (Settings → Tools, setting `mcp_gateway`, off by default): one list of MCP servers every harness reaches through `/mcp/up/{name}` with the session's native-tools bearer, so agents never hold a server's credentials. `resolve.rs` (pure: which servers a session gets, thread > project > list switch, `${VAR}` expansion, what is left out and why), `relay.rs` (HTTP byte relay and stdio relay, revalidated before every send), `pool.rs` (stdio processes: one per server, account and project for `Shared` (another machine's sessions use the host's home as their project), one per session for `PerSession` (browser servers by default); stopped after 30 minutes idle by the settle sweep; one restart after a crash), `mux.rs` (pure: many sessions over one process: request ids and progress tokens rewritten, `list_changed` fanned out to every session's GET stream, sampling/elicitation passed to the one session with a call in flight and refused otherwise, `resources/subscribe` counted per session), `oauth.rs` (T3 Code's `McpClientOAuth`: discovery, dynamic registration, PKCE, `offline_access`, tokens sealed in the secret store), `signin.rs` (loopback callback, handoff, the thread's Sign in cards, kept in `meta` as `mcp.card.*` across restarts), `found.rs` (read-only import from Claude, Codex, Cursor, Kiro, Antigravity and `.mcp.json`), `icons.rs` (`mcp.icon`: a listed HTTP server's own icon in T3's order, `serverInfo.icons` then favicons, rasterised by `link_icon.rs` and kept in `cache/mcp-icons/`; GPUIX draws catalog and known-package marks from `src/mcp/brands.ts`), `client.rs` (flattened `<server>__<tool>` tools for Pi/OMP and Antigravity's `-p`; Cursor gets the routes as inline SDK `mcpServers` on every run and Antigravity on ACP as HTTP session servers, both as T3 Code does), `peers.rs` (servers on other machines: each member's shared list from `peer.mcp.servers`, merged by `resolve_with_peers` (local wins, a selection's `host` picks a machine, Use both names each, offline left out), a remote route forwarded as an `mcp` stream on the peer session (`network/relay.rs` `forward_mcp`/`serve_mcp`) and served on the host as a session of its own under `machine:tools`; tests in `network/mcp_peers_tests.rs`), `settings.rs`/`rpc.rs` (`mcp.*` methods, secrets out of `settings.json`, the one-time Coordinator fold). Per-harness wiring is `orchestrator/mcp_gateway.rs` and `SessionConfig.mcp_gateway` in the drivers; `kybern mcp …` is the CLI. |
| `services/connect` | The hosted service of Kybern Connect: a Cloudflare Worker with Durable Objects that signs people in and forwards encrypted bytes between their devices. Contract `docs/design/connect.md`, README there. It must stay free: no timers, storage or plain `accept()` while forwarding, which its tests check. Deployed on its own, never by a release. |
| `crates/kybern-client` | Async JSON-RPC client used by the CLI and the daemon. |
| `crates/kybern-cli` | The `kybern` CLI (`lib.rs`). Also the integration harness. |
| `apps/gpuix` | Kybern GPUIX, the desktop app (see below). Ships for macOS, Windows (NSIS) and Linux (AppImage, .deb, .rpm) from the same release as the daemon. |
| `apps/mobile` | Expo SDK 58 Android/iOS companion (pnpm 11, exact pins). Expo Router, Ink theme, streamed conversations, approvals, files, terminals, and tasks. See `apps/mobile/README.md`. |
| `packages/kybern-client` | Shared TypeScript transport, address/pairing helpers, wire types, transcript projection, and composer/provider-input helpers. GPUIX and mobile import these sources; its tests (`tests/`) run in CI's `gpuix` job. |
| Kybern UI | Native interface an agent writes in a ```` ```ui ```` fence (JSX plus `<script>`): the first choice for tables, plans, numbers and questions; HTML pages (`kybern_html_publish`) are for what it cannot draw. Sessions learn it from the agent guide. `packages/kybern-client/src/ui/`: `contract.ts` (what renderers build against), `catalog.ts` (components and props; the agent guide's list is generated from it by `scripts/ui-eval/guide-catalog.mjs --write`, then bump `GUIDE_VERSION`), `realm.ts` (runs inside the sandbox; normalises what agents really write, so both apps draw it alike), `session.ts`, `sheet.ts` (a block that opens with a title stands on one outlined sheet, hairlines between its sections) and `hues.ts` (icon and chart colours), both shared so the apps look alike, `question.ts` (`kybern_ask_user` with a `ui` block that waits). Desktop: `apps/gpuix/src/ui/engine/` (QuickJS-ng as WebAssembly, one instance per block; README there) and `ui/render/`. Phone: `apps/mobile/src/kui/` and the native module `apps/mobile/modules/kybern-ui-sandbox`. Block code is untrusted: it reaches nothing but the catalog, and every action comes from a reader's tap. After changing the catalog, runtime or guide run `scripts/ui-eval/` (README there); `scripts/ui-redteam/` tries to break out. |

The old GPUI client is on the `gpui` branch. Do not port its views back.

### Kybern GPUIX (`apps/gpuix`)

| Path | What |
| --- | --- |
| `src/` | The app: `main.tsx` (boot), `App.tsx`, `state.ts`, `shared/` (theme math, formatting, accounts, notes/tasks models and transcript helpers that came from the Tauri app; imported as `@/…` or by relative path, tests in `shared/tests`), one folder per surface (`transcript/`, `composer/`, `sidebar/`, `nav/`, `dock/`, `notes/`, `tasks/`, `pulls/`, `settings/`, `split/`, `tabs/`, `terminal/`, …), `accounts/` (every machine's accounts merged by `<kind>:<email>`: pure `unified.ts`/`offers.ts`/`queue.ts`/`limit.ts` with tests, the multi-machine `store.ts`, offer cards; calls a current daemon may lack go through `adapter.ts`, checked by `daemon.info.features`; `bun src/accounts/accounts.shots.ts` drives it on a three-machine fixture). `kit/` holds the UI primitives (read `kit/README.md`), `icons.tsx` the icon set. |
| `src/remote/` | Remote screens: the Desktop tab (`Desktop.tsx`, `desktops.ts`, `ControlPill.tsx` for what the agent does and Take over) and the Phone panel (`Phone.tsx`, `phones.ts` for the phones of every machine and their pictures). `stream/` is the live picture for any of them: `stream.ts` (owner, and the contract in its first comment), `page.html` (decodes, draws, takes input), `Surface.tsx`, `decoder/` (H.264 in WebAssembly for Linux; `bun src/remote/stream/decoder/build.ts` builds it, commit `h264.wasm` and `h264.json` together). |
| `src/platform/`, `src/shell/`, `src/native/` | Per-OS services and window shell: shortcut keys (`platform/keys.ts`: ⌘ on macOS, Ctrl elsewhere), fonts, OS display settings, window chrome, notifications, updates, and wrappers over the addon. |
| `native/` | The patched GPUIX addon. `FORK` pins the forks, `update.sh` builds it into `native/build`, and `README.md` (long; search it) documents islands, cached views, input and every native change. `*-check.ts` / `*-lab.tsx` are the on-screen checks; `check-harness.ts` runs them. `wpe/` builds the Linux web view's WebKit; `webview-*` are the per-OS web view hosts. |
| `packaging/`, `scripts/package-*.ts` | Per-OS packages, installers and their checks (`packaging/README.md`). |
| `scripts/run-platform-checks.ts` | The Linux/Windows check runner the `GPUIX platforms` workflow calls. |
| `PORTING-PLATFORMS.md`, `WEBVIEW-PLATFORMS.md` | The Windows/Linux port: status per work package, known gaps, CI and hardware findings, and the record of the Tauri retirement. |

## Build and run

```sh
cargo build -p kybern                                    # seconds; kybernd + kybern
./target/debug/kybernd --data-dir /tmp/kyb --port 4199   # scratch daemon
./target/debug/kybern --data-dir /tmp/kyb providers

cd apps/gpuix
pnpm install --frozen-lockfile
native/update.sh                      # build the patched addon pinned in native/FORK (minutes)
KYBERN_DATA_DIR=/tmp/kyb pnpm dev     # GPUIX against the scratch daemon; omit for ~/.kybern
pnpm screenshot out.png               # background launch and a PNG of the window
```

In a separate checkout or worktree, explicitly set `CARGO_TARGET_DIR` to that
checkout's own `target` directory for Cargo commands. An inherited
value can point at the running app's checkout and overwrite its daemon even
when the sources and test data are isolated.

Use a scratch `--data-dir` for testing so `~/.kybern` stays clean. The app
connects to the daemon named by `KYBERN_DATA_DIR` (port and token files) and
spawns `kybernd` from its own directory or `PATH` when none is reachable.
`KYBERN_NO_ACTIVATE=1` keeps the window from stealing focus.

Without `native/build`, GPUIX falls back to the stock npm addon and loses the
patched features; `KYBERN_GPUIX_NATIVE=npm` forces that. Daemons outlive
desktop windows. For an app-managed local endpoint, the desktop restarts a
daemon whose version is incompatible or whose binary is older than the staged
binary. Explicit `KYBERN_URL` endpoints remain externally managed and are never
stopped by the app.

### Disk usage and cleanup

Disk space is a development budget. Do not leave large build directories in
every checkout or worktree. On September 19, 2026, unused Rust build output and
plugin staging alone required a 41 GiB cleanup.

- Before a native build, dependency installation, simulator download, or large
  test run, check free space on the workspace volume and measure the relevant
  build/cache directories. Check again after heavy work. Below **30 GiB free**,
  pause new disk-heavy work, reclaim this task's unused generated files, and
  recheck. If that is insufficient, report the blocker rather than filling
  the disk. Do not skip required validation to meet the budget.
- Reuse one `CARGO_TARGET_DIR` inside the current checkout. Never create a new
  target directory per command, copy an existing `target/` into a worktree, or
  point another checkout at the running app's target directory. Use
  `CARGO_INCREMENTAL=0` for disposable worktree builds and one-off validation;
  retain incremental compilation only for an actively iterated checkout.
- Run the checks required for the change; avoid redundant full workspace
  builds, release builds, native exports, or installations. Research/review
  worktrees should not install dependencies or compile unless needed. If a
  task adds **10 GiB** or its target directory exceeds **15 GiB**, inspect and
  remove obsolete task artifacts before starting another heavy run. These are
  cleanup checkpoints, not permission to interrupt a running build.
- Before finishing work in a temporary checkout/worktree, remove its generated
  Rust targets, task-created native DerivedData, disposable dependency installs,
  scratch test data, and redundant exports after preserving deliverables and
  validation evidence. Track custom output paths, including `.cargo/target`.
  Cleanup of this task's unused generated artifacts is part of the task and
  does not require a separate confirmation. When a task's own worktree is
  done (its work merged or dropped, nothing uncommitted), remove it with its
  local branch (`git worktree remove`, `git branch -D`), including the
  `~/.kybern/worktrees/<project>/<id>` worktrees its delegated agents made.
  Leave worktrees other tasks or sessions own.
- Before deleting build output, check running builds, daemons, and open files.
  Stop only scratch processes owned by this task. Never run `cargo clean`,
  sweep, or remove output used by an active desktop, daemon, build, or another
  task. Preserve the user's installed daemon and normal `~/.kybern` data.
- Keep build outputs, dependency trees, scratch data, and recordings out of
  commits and handoff copies. Do not create full repository backups or duplicate
  dependency caches for routine validation. Measure relevant agent snapshot or
  staging growth when investigating disk pressure; do not automatically delete
  chat history, recovery snapshots, or backups.
- Reuse installed mobile runtimes and devices. The user tests on **iPadOS 27.0**;
  preserve its device support. Do not install extra simulator runtimes without
  a task requirement or erase simulator app data, signing assets, or release
  archives as routine cache cleanup.
- For disk-heavy tasks, report free space before/after and any large generated
  directories retained with the reason. File deletion may leave blocks held
  by APFS snapshots; verify actual free space (`diskutil info /`, "Container
  Free Space") instead of claiming the directory size was reclaimed. Do not thin
  Time Machine snapshots as routine build cleanup.
- Rust builds go through kache (`rustc-wrapper` in `~/.cargo/config.toml`), a
  shared build cache in `~/Library/Caches/kache` capped at 10 GiB by
  `~/.config/kache/config.toml`. `kache stats` shows it, and `kache gc
  --max-age 2d` trims it. Remove a finished worktree's own `target/`; the
  cache keeps what other builds can reuse.

## GPUIX native forks

The addon is built from two forks: `Tresnanda/gpuix` (the N-API addon, with a
`zed` submodule) and `Tresnanda/zed` (GPUI). `apps/gpuix/native/FORK` pins both
(`commit=`, `zed=`); `update.sh` builds exactly that pin. Read "Changing the
native module" in `apps/gpuix/native/README.md` first.

- A native change is a commit on the forks plus a new pin in the same Kybern
  commit as the app change that needs it. `kybern` is the shipped line and
  `next` the integration line; parallel work uses its own branch (`wp3`,
  `winhw2`, …) and only the integrating agent merges into `next`, then
  fast-forwards `kybern`. Never force-push either.
- Merging fork branches: fetch before using `origin/next` as a parent (an
  explicit-SHA push does not update remote-tracking refs), bump the gpuix
  `zed` gitlink to the merged zed commit, and check `git diff --stat` of every
  hand-built commit before pushing. A clean text merge can still break the
  build: after any merge that touches `Cargo.toml`, check for duplicated
  `[...]` tables.
- A Metal change needs its WGSL and HLSL counterparts in the same commit. A
  struct shared with the shaders must keep the same layout on all three.
- Code that only exists on some platforms needs a `cfg` gate in Rust or a
  `process.platform` check in TypeScript. The macOS build is the one most often
  broken by Windows/Linux work; build it before pinning.

## Cross-platform checks

- `.github/workflows/gpuix-platforms.yml` runs the GPUIX on-screen checks on
  Windows (Direct3D 11 on WARP), Linux X11, Wayland and Ubuntu 24.04. Dispatch
  it on a pushed branch: `gh workflow run gpuix-platforms.yml --ref <branch>
  -f checks=all` (or a comma list). Linux X11 and Windows spread their checks
  over parallel jobs (`run-platform-checks.ts --shard k/n`: five on Linux X11,
  four on Windows, balanced per run by its `SECONDS` table, each `settings`
  appearance in a job of its own), and each OS builds its scratch `kybernd`
  once while those jobs set up. A full run takes about ten minutes plus any
  wait for runners once the addon cache is warm; a cold addon build adds about
  ten minutes. Give a new slow check a `SECONDS` entry, or split it into runs
  like `settings`. The runners have no GPU, and some checks are listed as known
  gaps.
- The Linux web view's WPE WebKit build (`gpuix-wpe.yml`) takes about two hours
  cold. It is cached by the hash of `native/wpe/wpe-version.sh`, `build-wpe.sh`
  and the patches. GitHub caches are branch-scoped: a tag can only reuse main's
  cache. Changing a WPE patch costs one cold build per branch that runs it.
- `ci.yml` runs GPUIX tests on Linux, where Ctrl is the primary shortcut key.
  Tests written for macOS shortcuts set `setKeyPlatform('darwin')` from
  `src/platform/keys.ts`; off-macOS cases set their platform themselves.
- PR CI runs `cargo check --workspace --all-targets` on `windows-latest`
  when Rust inputs change, on PRs and ordinary main pushes; release version
  bumps and manual full CI runs always include it. Warnings fail the
  check, and test code is checked without running Windows tests. Full Windows
  builds run in `GPUIX platforms` and in the release. Grep new daemon code for
  Unix-only APIs (`os::unix`, `libc::`, `/proc/`) without a `cfg` gate before tagging.
- Real hardware: the user's Windows 11 PC is `ssh satyamas` (RTX 3060 and AMD
  iGPU, WSL Ubuntu with a 22.04 chroot for release-floor Linux builds). Use it
  for real-GPU checks and as a fast dev build box, one lane at a time; PRs,
  CI and releases stay on GitHub, and it is never a CI runner. Never touch the
  user's own files, conda or shell profiles there, and never send OS input
  unless Kybern's own window is in front.

## Mobile app

- Read `apps/mobile/README.md` before working on the companion. Reuse
  `src/ui/primitives.tsx`, `src/ui/theme.tsx`, and existing feature components.
  Icons need both an SF Symbol (iOS) and a Hugeicons glyph (Android, stroke
  rounded, imported by its own path) in `src/ui/icons.ts`.
- Android uses custom themed components and liquid-gooey-style motion, not stock
  native Android controls. Menus must have opaque readable surfaces. iOS may use
  native Liquid Glass. Preserve this platform distinction when adding UI.
- `app/` contains routes; `src/features/` holds conversation/workspace UI;
  `src/state/runtime.ts` owns secure connections, subscriptions, and hydration.
  Keep the shared TypeScript client and Rust wire types synchronized.
- Preserve settled transcript identities, bounded history, paced streaming,
  exact final text, and readable formatting. Mobile performance notes live in
  `apps/mobile/perf/`; desktop checks do not exercise React Native.
- Use `pnpm start:go --lan` for SDK 58-compatible Expo Go, or `pnpm start --lan`
  for an installed development build. `pnpm ios` / `pnpm android` compile the
  native app. The `preview` EAS profile produces an APK without Metro.
- EAS belongs to personal account `treshnanda`, project `kybern-mobile`.
  Preserve the explicit owner and project ID; do not move builds to `beme-mobile`.
  Run EAS commands from `apps/mobile`. Root `.easignore` must retain both the
  mobile app and `packages/kybern-client`, excluding local artifacts and caches.
- Native config is generated. Expo SDK 58's template supplies the iOS 27
  scene delegate (`ExpoAppSceneDelegate`). `withAndroidLocalNetworking.js` permits direct
  LAN/Tailscale HTTP/WebSocket connections in release APKs; test release config,
  since Expo Go and debug builds can hide native configuration errors.
- Native sockets use the existing trusted Kybern origin and authorization
  header through `nativeSocket.ts`. Preserve identity verification and the
  browser ticket flow. Save redeemed pairing credentials before connecting so
  a failed socket handshake does not consume the only recovery path.
- Test with a scratch daemon. Cleanup may stop scratch daemons and Metro and
  remove generated build caches, but preserve the user's normal `~/.kybern`
  data and installed daemon needed by their desktop/mobile sessions.

## Computer use

- `crates/kybern-daemon/src/computer/` exposes `kybern_computer_*` native tools to
  every harness except Codex, which keeps OpenAI's bundled plugin. The daemon
  asks per-app consent itself (`kybern_computer_use` approvals) because harness
  approval of Kybern tools is inconsistent.
- In a sandbox the same tools use its own screen (`ComputerUse::in_sandbox`, `computer/cua/sandbox.rs`): no consent, no setting,
  the real pointer, fewer tools, and a turn before every action (`docs/design/sandboxes.md`, "The screen").
- CuaDriver is installed separately into `/Applications/CuaDriver.app` and owns
  the Accessibility and Screen Recording grants. Kybern never bundles it; the
  pinned installer and minimum version live in `computer/driver.rs` and
  `computer/setup.rs`. `kybern computer doctor` explains each requirement.
- Kybern starts CuaDriver's daemon itself (`open --env … serve`), with
  `--no-overlay` unless `computer_use.show_cursor` is on; its cursor overlay
  held 0.9–1.6 GB in live runs. The daemon reads its speed settings from its
  own environment: the post-action window watch (1000 ms by default, most of
  each click) is 150 ms. Kybern stops a daemon it launched when idle and on
  exit, and leaves one it found running. Measure the daemon with `footprint`,
  not RSS, and per-call timings with `RUST_LOG=kybern::computer=debug`.
- `@Computer` is a `Mention` with path `kybern://computer`. The daemon lists
  it in `skills.list` and expands it into an instruction only in the copy a
  provider receives. An idle session spawned without the tools is resumed
  with them at turn start; otherwise the agent is told the tools are missing.
  `computer.frame` feeds the desktop live view; frames are captured only
  while a client polls and are never persisted.
- Claude Code defers MCP tools, so `kybern_computer_help` is rarely read. Put
  must-know guidance in the @Computer instruction or tool descriptions, and
  app-specific quirks seen in real runs in `quirk_note` (shown once per session).
- App notes (`computer/notes.rs`) are what agents learned about one app, saved
  with `kybern_computer_note` as `<data dir>/computer-notes/<bundle id>.md` and
  shown with the quirk note the first time a session uses the app. They reach
  later prompts, so they stay small (1500 characters), are framed as hints, and
  are editable in Settings → Computer use and `kybern computer notes`.
- Keep the contract cheap: accessibility text by default, screenshots only on
  request, batched `act` steps that return a diff. Run the real-app check with
  `cargo test -p kybern-daemon computer::live -- --ignored --nocapture`.

## Release versions

Daemon, CLI and GPUIX share the workspace version and
`vX.Y.Z` release pipeline. Dev releases (`vX.Y.Z-dev.N`, GitHub prereleases with
`latest-dev.json` on the rolling `dev-feed` release) reach installs on the Dev
update track first; stable versions are promoted from them (RELEASING.md,
"Update tracks"). The mobile app has its own `expo.version`; EAS manages native build
numbers remotely. A push to `main` is not a release. The desktop release script
does not version or build mobile. See `RELEASING.md`.
Do not push mobile version tags through the broad daemon release trigger without
first separating the workflows. Breaking protocol changes require a coordinated
`PROTOCOL_VERSION` change; additive features may need a newer daemon too.

Every main push prebuilds the release's `kybernd`/`kybern` archives for every
target (`dist-cache.yml`, "Dist prebuild", kept 14 days); the tag's release
restores the ones built for its exact commit and only builds a target that has
none, so it publishes in about ten minutes (RELEASING.md, "Prebuilt archives").

Release order:
1. Bump versions and the CHANGELOG in the PR.
2. Merge it.
3. Wait for the full CI suite, macOS tests included, on that exact main commit;
   stable version bumps run it automatically. Otherwise dispatch
   `gh workflow run ci.yml --ref main` while main points at the candidate.
   The release gate
   (`scripts/check-release-ci.mjs`) rejects filtered runs with skipped jobs and
   checks for a different commit.
4. Wait for main's Dist prebuild run of that commit (and main's WPE run if the
   recipe changed). Without a prebuild the release still works but compiles
   for up to 17 minutes; it logs which target it built and why.
5. Push an annotated `vX.Y.Z` tag. `scripts/release.sh` does steps 4 and 5
   itself: it pushes the bump, waits for the prebuild and CI, then the tag.

Afterwards, check that `latest.json` lists the macOS `-gpuix` keys; the
`windows-x86_64` and `linux-x86_64` betas join it a few minutes later from the
"Desktop beta release" run on the same tag (re-run its failed jobs to add one). Before a mobile update, compare
`eas update`'s runtime with the installed builds (`eas build:list`).

## Tests and checks

```sh
cargo test --workspace                                    # unit + snapshot + live driver tests
cargo nextest run --workspace                             # the same tests the way CI runs them, one process each
cargo test -p kybern-drivers --test live_drivers          # runs real agent CLIs when installed, skips otherwise
cargo fmt --all --check && cargo clippy --workspace -- -D warnings

cd apps/gpuix && pnpm typecheck && bun test --path-ignore-patterns 'native/upstream/**'
node --experimental-strip-types --test packages/kybern-client/tests/*.test.mjs

cd apps/mobile
pnpm typecheck && pnpm test
pnpm exec expo-doctor
pnpm exec expo export --platform all
```

Protocol changes break `crates/kybern-protocol/tests/snapshots`. That is the
point: review the diff, then `INSTA_UPDATE=always cargo test -p kybern-protocol`.
CI runs fmt and clippy on ubuntu and macos and the Rust tests on ubuntu, checks
every Rust target on Windows without running tests, and runs the GPUIX,
shared-client and release checks on ubuntu (see Cross-platform checks for the
GPUIX on-screen checks). The macOS tests run on manual runs, on stable
version bumps (the release gate needs them) and when CI itself changes, so a
macOS-only test failure can surface at a stable release; before one, or after
macOS-specific work, run `gh workflow run ci.yml --ref main`. Clippy still catches macOS
compile errors on every change. The tests run in three legs per runner (the
daemon's unit tests; the integration tests and binaries of the daemon and the
shipped `kybern` package; every other crate), so no runner compiles the daemon
twice at once, and sccache keeps the workspace's library crates between runs.
The daemon's unit tests run on an 8-core instabox box, and macOS clippy on an
instabox Mac, while the repository variables `INSTABOX_LINUX`
(`instabox-large`) and `INSTABOX_MACOS` name a label. If those jobs stay
queued, `instabox ci` says why; to use GitHub's runners instead, run
`gh variable delete <name>`, cancel the run and start it again. instabox costs
money, so only this repository's pull requests use it; main, manual and
fork runs, signing and publishing use GitHub's free runners. CI doesn't
repeat a job that already passed for exactly the same code, so main after an
up-to-date pull request takes seconds.
The Rust tests run under cargo-nextest (`.config/nextest.toml`), each in its own
process; the workspace has no doctests, which nextest skips, so the first one
needs `cargo test --workspace --doc` added to `ci.yml`. Every workflow must
finish within 10 minutes, apart from a cold WPE WebKit build
(`gpuix-wpe.yml`); measure the jobs on a real run when you add slow tests or
steps, and never add a sleep-based or wall-clock test.
A test that fails at random on CI is quarantined, not rerun until green: the CI
profile retries a failed test once, and one that then passes keeps the job
green but is listed under "Flaky tests" in the job summary and as a run
annotation (`scripts/report-flaky-tests.mjs`). Flaky tests are not filed as
GitHub issues; track them as Kybern tasks instead. Each still has to be fixed or
the test removed; make tests wait on events or conditions, not sleeps or
clocks. A test that fails both attempts fails CI.
Mobile checks and EAS builds are currently manual; run the mobile checks for
mobile or shared-client changes. Native configuration changes need a new build.
EAS Update uses preview/production channels and fingerprint runtime compatibility.
Use the corresponding `--environment` when publishing and verify the runtime
matches the intended native build. Keep transcript pages sequence-bounded and
replay events received during hydration; preserve row identity and reading position.

## Conventions

- Adding an RPC method: struct pair + `method!` in `methods.rs`, add it to
  `registry!`, add it to `bin/schema.rs`, handle it in `daemon/src/rpc.rs`,
  add a CLI subcommand, mirror the types and the `Methods` map entry in
  `packages/kybern-client/src/types.ts` (every client imports it). Scope is
  enforced in `ws.rs` from the registry.
- Adding a driver: implement the traits in `drivers/src/lib.rs`, register in
  `registry.rs`, add a live test in `tests/live_drivers.rs`, document the
  permission-mode mapping in `docs/architecture.md`. Speak the agent's own
  protocol; do not add a shared abstraction layer. Follow
  `docs/harness-parity.md` for spawned-agent and background-process lifecycle,
  controls, recovery, and UI parity.
- Provider subagents: every runtime task of kind `Agent` gets a read-only child
  thread (`Thread.subagent`, store migration 17, `orchestrator/subagents.rs`),
  created and refreshed from the task snapshot and fed with the subagent's own
  prompt, messages, reasoning and tool calls under its own turn. Drivers tag that
  output with an `EventOrigin::Agent` origin, a tool `parent_id`, or
  `DriverEvent::SubagentOnly` and send the launch prompt as
  `DriverEvent::SubagentPrompt`; child prose never enters the parent log, and
  child tool calls nest in the parent only where a harness already did that
  (Claude, Cursor's SDK). Sends, steering and edits to a subagent thread are rejected;
  `tasks.stop`, `tasks.background` and `threads.interrupt` accept its id.
  `threads.list` omits subagent threads unless `include_subagents` or
  `parent_thread_id` is set, and clients must keep them out of normal lists
  (`isSubagentThread` in `packages/kybern-client`). Archiving a thread archives
  its subagent threads.
  Rules for grouping, phases, copy and sidebar visibility live in
  `packages/kybern-client/src/subagents.ts`; a subagent is an ordinary,
  read-only thread page in the clients.
- A delegated agent is finished when its turn ended and nothing will start it again (`docs/design/delegated-agents.md`,
  `orchestrator/still_working.rs`). A harness that wakes its agent for background work belongs in `wakes_its_agent`.
- Events are append-only. New behavior means a new `EventPayload` variant plus
  handling in `store/projection.rs` and the shared transcript projection in
  `packages/kybern-client` (which GPUIX and mobile use). Clients ignore
  unknown kinds.
- Fast loads: `threads.list {since_seq}` returns rows whose `threads.change_seq` (store triggers on threads, approvals
  and remote children) passed the cursor; `settled_limit` keeps active threads plus the newest settled ones. A
  `threads.get` `page_budget` sizes pages by turns, rows and bytes; `events.subscribe` `gap_snapshot` answers a gap over
  128 events or 1 MiB with a snapshot through `head_seq`. `POST /threads/{id}/snapshot` is the same page gzipped.
- Thread anchors for rewind are recorded on `TurnCompleted` (`TurnAnchors`).
- `serde_json` has `preserve_order` on for deterministic schemas. Keep it.
- Copy: sentence case, verb-first buttons, errors say what to do next.

## Design rules (desktop and mobile)

- Follow Apple's Human Interface Guidelines. Agents that have them load the
  `interfaces:better-ui`, `interfaces:better-typography`,
  `interfaces:better-layout`, `interfaces:better-writing`, `apple-design` and
  `animate` skills before UI work.
- Less is more. Before adding an element, a line of text or an animation, ask
  whether it makes the result better; leaving it out is the default.
- Let the layout do the explaining. Grouping, position, icons and the control
  itself carry the meaning, so don't add secondary labels, helper
  descriptions, subtitles or captions that repeat them.
- Don't add gratuitous text or ornament: no eyebrow labels (small uppercase
  kickers above a heading), taglines, decorative badges or counts that no one
  needs to act on.
- Animate only with a purpose, and only as often as people can stand it.
  Keyboard actions and anything opened many times a day open instantly; skip
  entrance animation on frequent menus and hover transitions on dense lists.

## Errors people can act on (desktop, mobile and daemon)

Every error a person sees says, in plain words, what happened and what to do
next. This applies to every new feature, not only the screens that have been
converted.

- A headline that states the outcome or the fix ("Install GitHub CLI to see
  pull requests", "SatyaMas is offline"), sentence case, no period. Never
  "Error", "RPC", "invalid params", "not found:", class names, stack traces
  or file paths in a headline.
- One sentence of help, then a button that fixes it where one exists
  (install, sign in, try again, open settings, update). Name the machine when
  it isn't this one, and say when the person's work is safe.
- The technical text goes behind **Show details**, with copy and
  **Report a problem**, never in the headline or a toast's title.
- Daemon RPC errors carry `data.problem` (kind, subject, action), and a failed
  turn carries `problem` on `TurnFailed`/`ProviderNotice`. Clients word the
  copy with `describeProblem` / `describeTurnFailure` from
  `packages/kybern-client/src/problems.ts`, keyed by kind and subject.
- Show it with the shared components: GPUIX `kit/Problem.tsx`
  (`ProblemState`, `ProblemRow`, `ProblemLine`), `toastProblem` and
  `problemSentence`; mobile `src/ui/Problem.tsx`. Fix buttons map through
  `apps/gpuix/src/problems/actions.ts`; mobile never installs or signs in on a
  computer remotely and says which computer to do it on.
- `apps/gpuix/src/problems/rawErrors.test.ts` fails when `String(e)`,
  `errorText(`, a caught error's `.message` or `${e}` reaches the UI. Keep its
  allowlist empty.

## Desktop UI rules

GPUIX (`apps/gpuix`):

- Reuse `src/kit` (read `kit/README.md`) and the shared surfaces before writing
  new styles. Colors and materials come from `src/theme.ts`, which builds on
  the theme math in `src/shared/lib/kit/theme`. Keep the look the user approved: change only what was
  asked.
- Shortcuts go through `src/platform/keys.ts` (`isPrimary`, `SHORTCUT`), and
  labels are written in macOS glyphs, which the kit converts to "Ctrl+…" off
  macOS. A focused terminal keeps Ctrl and Alt for the shell, and AltGr
  (Ctrl+Alt with a composed character) must type its character.
- Read `apps/gpuix/native/README.md` (islands, cached views, wrapper layout
  cost) before changing transcript rows, lists or anything per frame.

- Dependencies are exact-pinned; `.npmrc` sets `save-exact` and
  `ignore-scripts`. Check socket.dev before adding a package.

## Performance and visual quality

Responsiveness and visual quality are joint acceptance criteria. Preserve the
kit's hierarchy, materials, typography, and useful motion while reducing work.
Before changing transcripts, Markdown, state subscriptions, navigation rails,
window materials, or animations, read `apps/gpuix/native/README.md` and the
GPUIX reports in `apps/gpuix/perf/` for the affected path. The retired Tauri
app's measured WebKit regressions and fixes are kept in
[its performance guide](apps/gpuix/perf/tauri/README.md); its principles still
apply, its WebKit specifics do not.

- Keep settled turn objects, row keys, Markdown component types, and highlighted
  DOM stable. A streaming update should invalidate the affected content only.
- Bound mounted history and large expanded work through the existing virtual
  rows. Unmount closed details after their exit; preserve selection, focus,
  wrapping, expansion, reading position, and follow behavior across remounts.
- Keep large Markdown parsing and syntax highlighting in the existing workers.
  Retain bounded queues/caches, cancellation, prefix progress, final catch-up,
  and readable failure fallbacks. Assert actual formatted output as well as text.
- Derive navigation from transcript data, cache bounded previews, and coalesce
  geometry reads once per frame. Offscreen messages must remain reachable.
- Reuse paced streaming and visibility-aware motion. Pause loops offscreen, in
  hidden windows, and in inactive panes; prefer opacity/transform over repainting
  colors. Keep typing and interaction feedback immediate.
- Use one intentional blur layer for a floating surface. Keep structural
  wrappers compatible with translucency, avoid duplicate pane tints, and verify
  light/dark, opaque, reduced-transparency, and increased-contrast states.
- Measure the failing workload before and after; verify appearance alongside
  timing. Run the relevant GPUIX on-screen checks plus the normal checks. A readable fallback, empty list, lost content, or
  removed visual effect does not count as an optimization.

Report CPU, commit time, frame intervals, input probes, and energy separately;
include the workload, runtime, hardware, and limitations with measurements.

## Verifying UI

GPUIX has an automation client: the on-screen checks in `apps/gpuix/native`
and `apps/gpuix/scripts` drive a real window through `check-harness.ts`, and
`pnpm screenshot` captures one. Use a scratch daemon, keep one window per
worktree, and screenshot only the app window. A locked or sleeping Mac screen
stops frames: wheel scrolls never land and captures fail.

## Pull requests

Every PR body, including release and delegated-agent PRs, uses this template
(also in `.github/pull_request_template.md`). Skip preambles, keep prose brief,
and use the project's own terms (`docs/architecture.md`).

Open every PR as a draft (`gh pr create --draft`). Drafts skip the Rust jobs,
which cost money. Push all your fixes, then run `gh pr ready` once and wait for
the `CI` check; a draft's `CI (draft)` doesn't count for merging. If CI fails or
more work comes up, run `gh pr ready --undo` before pushing again, collect every
fix, and mark it ready once more.

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

- **Before:** <screenshot/output/failing test run>
  **After:** <screenshot/output/passing test run>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word description>

<optional: potential ramifications of merge>
```

- **Summary:** the smallest view that makes the point: pseudocode for logic,
  a call tree for control flow, a component tree for UI (with the state and
  module boundaries that matter), a shallow file tree for a broad refactor,
  Mermaid for interaction or data flow, or a `diff` sketch of that same shape
  when the point is what changed. Use one or two of these, not all, and keep
  each one next to the short line it supports. Keep only the calls, files,
  props and boundaries a reviewer needs.
- **Evidence:** a before and an after. Screenshots are best for visual
  changes (app window only, per Verifying UI); next best is execution: the
  exact test that failed and now passes (as pseudocode), or command output.
  The repository is public: crop out private data, hostnames, and
  other people's content.
- **Merge Danger:** a two-way door can be walked back (a revert is cheap); a
  one-way door can't (store migrations, protocol breaks, deleted data, pushed
  tags, published updates). Blast radius names what could break: layout,
  mobile, other platforms, clients on older daemons, release, and so on.

## Delegated agents and branches

- A delegated worktree starts with a "kybern delegation base" commit that
  snapshots the parent's uncommitted and untracked files. Never push it: the
  repository is public. Build any branch you push (CI spikes included) from a
  public commit plus your own commits, and check `git log <base>..<branch>`
  first. Delete throwaway `spike/*` branches when done.
- Stage explicit paths; never `git add -A`.
- Wait for CI and long builds with a blocking command (`gh run watch <id>
  --exit-status`, or a loop) and end your turn only with the result. A
  delegated agent whose turn ends on "waiting…" is marked finished.
- In zsh, `$var:r`, `$var:c` and similar are modifiers, so write
  `"${sha}:refs/heads/x"` and `"${sha}:path"`. Unbraced, they silently push
  the wrong ref or read an empty file.

## Sharing image previews

Kybern shows a local image a reply references from any folder: a path relative
to the conversation's working folder, an absolute path or a `~/` path, in a
separate checkout or worktree too (the daemon's `/threads/{id}/image` route
serves any readable PNG, JPEG, GIF, WebP or AVIF file, judged by its content).
There is no need to copy a preview into the conversation's folder; reference
it where it is and verify it exists first.

Use `![Description](<path.png>)` for an inline preview. Keep generated
previews out of commits unless the user asks to include them. Follow the
thread-specific artifact guidance when Kybern provides the exact folder.

## Data directory

`~/.kybern/`: `state.sqlite`, `settings.json`, `keybindings.json`, `themes/`,
`daemon.token` (0600), `daemon.port`, `worktrees/`, `assets/`, `cache/` (harness model
catalogs, safe to delete).

### Branded image backgrounds

For Kybern promotional images, screenshot presentations, and illustrated feature
cards, reuse `assets/release-background.png` as the background.
It is the waves artwork (white, blue and near-black with film grain) that the update
notice and the network introduction show; `scripts/waves-artwork.py` draws it in every
size. The orange and purple artwork before it is retired: don't bring it back. Prefer
the repository asset so visuals remain reproducible. Keep functional UI previews and
content readable.
