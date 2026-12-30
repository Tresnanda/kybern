# Cursor's SDK, for older conversations

Cursor became Grok Build, and Kybern runs it with `grok` 2 (`../grok.rs`). `grok` can't open an agent of
Cursor's SDK, so a thread whose session id starts with `cursor-sdk:` keeps running here, on `@cursor/sdk`
**1.4.2**, with its whole context. Nothing new starts here.

- `usable` decides, before every turn: the pinned SDK (`~/.kybern/cache/cursor-sdk/1.4.2`), Node.js 22.13 or
  newer, and a sign-in (`CURSOR_API_KEY`, or the key an earlier Kybern saved in `~/.cursor/sdk/auth.json`) must
  all still be here. Kybern no longer installs, updates or signs in to the SDK.
- When one is gone, `admit_target` in the daemon hands the thread to a new `grok` session with the
  conversation so far, and the thread says so.
- The saved key also signs `grok` in until the person signs in to Grok Build itself (`grok::environment`).

## How it runs

Rust embeds `sdk/host.mjs` and owns one Node process per account and environment (`pool.rs`), shared by its
agents and its history readers. The host's `argv[1]` lies beside the SDK package, because the SDK finds its
helpers by walking up from there. The process outlives its last session by `HOST_LINGER`.

- **Permissions.** `auto` is the SDK's sandbox with its automatic review, `full-access` has neither. The SDK
  can't ask, so Supervised and Accept edits are refused.
- **Models.** A `cursor-model:` selection carries the model and the settings a person chose; they are sent as they
  are. A plain id is one picked since, from `grok`'s list.
- **Turns.** One SDK run is one turn. A crashed host resumes every confirmed agent and never sends a prompt
  twice. The first send after a resume may take over a run that was left open (`Agent.cancelRun`).
- **Tools.** Kybern's own tools are SDK custom tools that call the thread's MCP endpoint. The MCP gateway's servers
  go with each `send`; a team policy that refuses them gets one retry without them.
- **Usage.** `usage.rs` reads the account's plan from Cursor's dashboard service. `grok` accounts with a key use it
  too, as `grok usage` needs a login.

`KYBERN_CURSOR_SDK_DIR`, `KYBERN_CURSOR_NODE`, `KYBERN_CURSOR_AUTH_FILE` and `KYBERN_CURSOR_STATE_DIR` point it
elsewhere. `RUST_LOG=kybern_drivers::cursor::timing=debug` shows the phases of a start.

```sh
node --test crates/kybern-drivers/src/cursor/sdk/host.test.mjs
CARGO_INCREMENTAL=0 cargo test -p kybern-drivers --lib cursor
```
