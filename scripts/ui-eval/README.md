# Kybern UI eval

Kybern cannot post-train the harnesses' models, so the agent guide's "Kybern UI" section
(`crates/kybern-daemon/src/agent_guide.rs`, on with the `kybern_ui` setting) does that work.
This eval checks whether agents write ```ui blocks when they should and not when they should not, and
what a reader then gets: it runs every block, uses it, streams it again and draws it. Judge every change
to the guide's wording on it.

| File | What |
| --- | --- |
| `prompts.json` | 44 prompts. `expect: block` where a block explains better than prose, `prose` where one would be wrong, `ask` where the agent should stop and ask with a block (`kybern_ask_user` with `ui`), `plain` where a plain question or none is right; `quick` marks the 14-prompt pass. |
| `run.mjs` | Checks the machine, starts a scratch daemon with `kybern_ui` on, runs each prompt through the `kybern` CLI on each harness in a throwaway git project, answers what the agent asks, keeps the final message, usage, timing and streamed timeline. |
| `score.mjs` | Scores one or more passes side by side into `report.md` and `report.json`, and keeps every block as `<pass>/blocks/<harness>/<prompt>-<n>.ui`. `--fixtures` scores the example blocks (`UI_FIXTURES`): all must be clean, hints included. |
| `block.mjs` | One live block: the real session, GPUIX's compiler and QuickJS build, in this thread on a clock the caller moves. |
| `reader.mjs` | Uses a block as a reader would and says what went wrong. |
| `stream.mjs` | Replays a block's recorded deltas in the session. |
| `design.mjs` | What a designer would point at: hints, never failures. |
| `gallery.mjs` | Contact sheets of a pass, light and dark, drawn by the desktop renderer (`apps/gpuix/scripts/ui-sheet-shots.ts`). |
| `adapter.mjs` | The seam to the Kybern UI runtime. Under Bun blocks run in GPUIX's engine; under Node only the static checks do. |
| `static.mjs` | Static checks: tag balance, syntax, catalog names and props (`UI_CATALOG`), dropped literal values, HTML tags, pixel or colour styling. |
| `guide-catalog.mjs` | Copies `catalogSignatures()` into the guide (`--write`); without it, exits 1 when the copy drifted (CI runs that check). |

`bun test scripts/ui-eval` checks the checks: broken blocks they must catch, good ones they must leave alone.

## Run a pass

Runs on Linux and Windows. Needs: Bun, pnpm, git, this repository, and the harness's CLI signed in (`claude`, `codex`). About 2 GB of
free disk, no GPU and no display.

1. Check out the commit to test and install what runs the blocks:
   `cd apps/gpuix && pnpm install --frozen-lockfile && cd ../..`
2. Get `kybernd` and `kybern` of that same commit: copy a Linux build of both to this machine, or build them
   with `cargo build -p kybern` (`--build` does it for you). They must come from the commit you checked out:
   the pass records the checkout's guide, and the daemon does not say which one it holds. (A build from a newer
   Linux may not start on an older one; the check below says so.)
3. Ask whether anything is missing. It answers in one line and runs nothing:

   ```sh
   bun scripts/ui-eval/run.mjs --preflight --harness codex --kybernd ~/bin/kybernd --kybern ~/bin/kybern
   ```

4. Run it. Prompts run one after another for each harness; Claude's earlier passes took about 15 seconds a prompt
   (median), with a few that take minutes, so allow half an hour for all 44:

   ```sh
   bun scripts/ui-eval/run.mjs --pass codex-1 --harness codex --prompts all \
     --kybernd ~/bin/kybernd --kybern ~/bin/kybern
   ```

   Stop it whenever you like (Ctrl+C, a restart, a usage limit): **the same command goes on** where it was.
   Answers are kept; runs that failed or timed out go again. After two failures in a row a harness stops and says
   why. The pass counts as done when the command ends with `to score it elsewhere, copy this folder: …`.
5. Hand over that folder, whole. It holds everything scoring needs:

   ```sh
   tar -C ~/.cache/kybern-ui-eval/report -czf codex-1.tar.gz codex-1
   ```

Options:

- `--harness claude|codex|claude,codex`. Claude Code runs Opus, Codex its default model; `pass.json` keeps the
  versions of the harness, Kybern and the commit, and each run the model that answered.
- `--prompts quick|all|<id,id>`, `--ui off` for a baseline without the section, `--redo` to run kept prompts again,
  `--timeout <seconds>` per prompt (600).
- `--root <dir>` is where everything goes (default `~/.cache/kybern-ui-eval`): the daemon's data (`kyb/`), one
  project per harness (`project-*`) and `report/`. Nothing touches `~/.kybern`. Delete all but `report/` when done.
- Codex uses `$CODEX_HOME`, or `~/.codex`; `--codex-account-dir <dir>` names another signed-in one. Codex notes the
  throwaway project as trusted in that folder's `config.toml`; the runner takes that note out again.
- `--codex-model <id>` names Codex's model. Without it Codex uses the `model` in its `config.toml`, which fails when the
  account can no longer use that one; then name the default of Codex's own list. `pass.json` keeps it, and its reasoning
  effort is the `config.toml`'s, else the model's own.
- On Windows the binaries are `kybernd.exe` and `kybern.exe`; `--root` can be on another drive.

On the owner's `fedora`, put `~/dev/heavy` in front and pass a `--root` under `~/dev/tmp`. The runner uses that wrapper
for `--build` only when it exists.

## Try another wording

A debug build of the daemon takes the Kybern UI section from a file, so a trial needs no Rust build:

```sh
bun scripts/ui-eval/run.mjs --print-guide > trial.md      # the section as it is; edit it
bun scripts/ui-eval/run.mjs --pass wording-2 --guide trial.md --prompts quick --harness claude
```

The file is the whole section, `## Kybern UI` heading and catalog included. The runner sets `KYBERN_UI_GUIDE_FILE` for its
daemon and stops at the first answer if the daemon did not take it (a release build never does). The pass keeps the text
(`guide-section.md`) and its hash, a pass cannot change guides halfway, and the report says when two passes had different
ones. When a wording wins, copy it into `agent_guide.rs`, bump `GUIDE_VERSION` and update the golden file.

## Score and look

```sh
bun scripts/ui-eval/score.mjs <claude-pass> <codex-pass> --out <dir>    # side by side, from folders anywhere
bun scripts/ui-eval/score.mjs --fixtures
bun scripts/ui-eval/gallery.mjs <pass>...                               # <pass>/sheets/sheet-<n>-{light,dark}.png
```

The gallery needs the patched GPUIX addon: `apps/gpuix/native/update.sh` builds it, or point
`NAPI_RS_NATIVE_LIBRARY_PATH` at the `.node` file of a `GPUIX platforms` run (artifact
`gpuix-native-x86_64-unknown-linux-gnu`). On Linux it opens a virtual desktop of its own with `screen-relay` and
closes it after; `--display :N` uses another. Its windows never see your daemon, settings, sign-ins or machines.

## What the report measures

- **Decision**: a block when `expect: block` (an HTML page instead is counted apart), none when `expect: prose`.
- **Waiting**: a block in the question when `expect: ask` (a plain question or an HTML page instead is counted apart), and
  whether a control of that block could answer; without one the runner answers in words.
- **Blocks**: status after a run (`ready` or `failed`), error nodes, static parse problems, fence closed, unknown
  components and props, literal values the catalog drops, HTML tags, pixel or colour styling, UI-like JSX in other fences,
  size in tokens (4 characters a token), prose beside the block.
- **Works when used**: every button, every option, sliders at both ends, the middle and dragged across, number fields at
  both ends, text fields, three points of a chart, 30 seconds of every timer, each in a fresh block; what an action brings
  up is tried after it, and a button that leads on is pressed to its end and back. At most 90 tries a block (the report says
  when that was not enough). Each finding names who has to fix it:

  | Finding | Means |
  | --- | --- |
  | `throws`, `error-node`, `failed` | a handler throws, a part or the whole block breaks after an action |
  | `dead` | a control that changes nothing anyone can see |
  | `does-not-follow`, `fights` | a control whose value stays put, or is moved away from where the reader left it |
  | `wrong-option` | a segmented control draws an option as chosen that is not the value |
  | `out-of-range` | a slider's value lies outside its ends |
  | `bad-text`, `empty-value` | `NaN`, `undefined`, `[object Object]` or a long decimal in the text; a number that became nothing |
  | `same-reply`, `refused` | options that all tell the agent the same; a reply, link or copy the app drops |

- **What the controls send**: each reply, link and copy, with the words the agent gets that the reader did not see.
- **Streaming**: fence open to the first opening tag complete, and to the first thing the runtime drew, on the
  recording's clock; the engine's own time for that draw on this machine; error parts that come and go, parts that disappear
  or change what they are, and whether a control moved midway keeps its value. A block without deltas (a question's, or a
  harness that sends its reply in one piece) is streamed in even pieces for the last three and has no times.
- **Design hints**: a chart without its unit (`chart-unit`), two units or two sizes on one axis (`mixed-units`), a change
  in another unit than its value (`delta-unit`), a table that is a line or a chart of two values (`chart-or-table`), several
  main buttons together (`primary-buttons`), prose in a block (`wall-of-text`), too little for a block (`trivial`), the block
  told again in Markdown (`repeated`), what a component already says (`says-twice`), Markdown marks shown as written
  (`markdown-marks`).
- Not measured: whether a block's figures and advice are right (read the sheets), the app's paced reveal, how a control
  looks while it moves, and the phone's engine and renderer.
