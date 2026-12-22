# Kybern UI eval

Kybern cannot post-train the harnesses' models, so the agent guide's "Kybern UI" section
(`crates/kybern-daemon/src/agent_guide.rs`, on with the `kybern_ui` setting) does that work.
This eval checks whether agents use ```ui blocks when they should, avoid them when they should
not, and write blocks the runtime can draw. Judge every change to the guide's wording on it.

| File | What |
| --- | --- |
| `prompts.json` | About 45 prompts. `expect: block` where a block explains better than prose, `prose` where one would be wrong, `ask` where the agent should stop and ask with a block (`kybern_ask_user` with `ui`), `plain` where a plain question or none is right; `quick` marks the 14-prompt pass. |
| `run.mjs` | Builds `kybern` (optional), starts a scratch daemon with `kybern_ui` on, runs each prompt through the `kybern` CLI on each harness in a throwaway git project, answers what the agent asks (a block's first choice or its button, run in the real runtime; a plain card's first option), keeps the final message, usage, timing and streamed timeline. |
| `score.mjs` | Extracts the fences, runs and scores each block, and writes `report.md` and `report.json`, passes side by side. Keeps every block as `<pass>/blocks/<harness>/<prompt>-<n>.ui` with `blocks/index.json` for a gallery. `--fixtures` scores lane A's `UI_FIXTURES` (all should be clean). |
| `adapter.mjs` | `compileBlock(source)`, `runBlock(source)` and `answerBlock(source)`: the only seam to the Kybern UI runtime. Under Bun it runs GPUIX's session (sucrase + QuickJS in a Worker); under Node it falls back to the static checks. |
| `static.mjs` | The static checks: tag balance, script and expression syntax, first-element offset, catalog names and props (`UI_CATALOG`), literal values `coerceProps` drops, HTML tags, pixel or colour styling. |
| `guide-catalog.mjs` | Copies `catalogSignatures()` into the guide (`--write`); without it, exits 1 when the copy drifted. `packages/kybern-client/tests/ui-guide-catalog.test.mjs` runs the check in CI. |

## Run

On `fedora`, build and run through `~/dev/heavy`. Everything lives under `~/dev/tmp/kui-c`
(`--root`): the scratch daemon's data, one fixture project per harness and `report/`.

```sh
(cd apps/gpuix && ~/dev/heavy pnpm install --frozen-lockfile)   # sucrase and QuickJS for the runtime
CARGO_TARGET_DIR=$PWD/target CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=2 ~/dev/heavy cargo build -p kybern
~/dev/heavy bun scripts/ui-eval/run.mjs --pass p1 --prompts quick --harness claude,codex \
  --codex-account-dir <CODEX_HOME of a signed-in Codex account>
bun scripts/ui-eval/score.mjs ~/dev/tmp/kui-c/report/p1 ~/dev/tmp/kui-c/report/p2   # side by side
bun scripts/ui-eval/score.mjs --fixtures
```

- `--prompts quick|all|<id,id>`; `--ui off` runs the same prompts without the section, as a baseline.
- A result already on disk is kept; `--redo` runs it again.
- Claude Code runs Opus; Codex its default model. A scratch daemon has no Codex account of its own:
  pass `--codex-account-dir`, or Codex turns fail as signed out. Codex records the fixture project
  as trusted in that folder's `config.toml`; remove the entry afterwards.
- The daemon is stopped by its PID when the run ends. Delete `~/dev/tmp/kui-c/kyb` and the
  `project-*` folders when done; keep `report/`.

## What the report measures

- **Decision**: a block when `expect: block` (an HTML page instead is counted apart), none when
  `expect: prose`.
- **Waiting**: a block in the question when `expect: ask` (a plain question or an HTML page instead is counted apart), and
  whether a control of that block could answer; without one the runner answers in words.
- **Blocks**: status after one complete run (`ready` or `failed`), error nodes (`$run`, `$event`,
  `$loop` and per expression), static parse problems, fence closed, unknown components (rate over
  elements), unknown props, literal values the catalog drops, HTML tags, pixel or colour styling,
  UI-like JSX in other fences, size in tokens (4 characters a token), prose beside the block.
- **Streaming**: time from the fence opening to the first element's opening tag completing, from
  the CLI's streamed deltas as received. A harness that sends the reply in one piece has none.
- Not yet: reader events and timers (a block runs once, complete), and the first element drawn by
  the runtime while streaming (the timing uses the static first-element offset).
