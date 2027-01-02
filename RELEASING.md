# Releasing

A push to `main` updates the source and runs CI; it does not publish a new
installed-app version. Every `main` push also prebuilds the release's daemon
and CLI archives (see "Prebuilt archives" below), so a tag publishes in about
ten minutes without compiling. Publishing is a separate action.

| Release unit | Version and delivery |
| --- | --- |
| Daemon, CLI, and desktop | Share the Rust workspace version, which GPUIX's packaging reads. `scripts/release.sh X.Y.Z` updates it, pushes the bump to `main`, waits for that commit's Dist prebuild and CI, then pushes `vX.Y.Z`. The release workflow publishes the `kybernd` and `kybern` archives main prebuilt for that commit (building a target itself only when there is none); the desktop bundles, which include the daemon and CLI, reuse those binaries, and the GitHub Release is published at once. The `gpuix` job of `desktop.yml` builds Kybern GPUIX (`apps/gpuix`) for Apple Silicon and Intel Macs from the same dist binaries and attaches `kybern-gpuix_<version>_<aarch64|x86_64>.app.tar.gz` plus their signatures; `latest.json` carries them as `darwin-aarch64-gpuix` and `darwin-x86_64-gpuix`. The `gpuix-windows` beta (`desktop-beta.yml`) builds the Windows x64 installer `kybern-gpuix_<version>_x64-setup.exe` (`scripts/bundle-gpuix-windows.sh`) and its signature, published as `windows-x86_64-gpuix`; the `gpuix-linux` beta builds the Linux x86_64 packages on `ubuntu-22.04` from dist's static musl binaries: `kybern-gpuix_<version>_x86_64.AppImage` (signed; `latest.json` key `linux-x86_64-gpuix`), `.deb` and `.rpm`. Both run beside the release and join it once it is published; a beta failure only leaves its entry out (see "Beta bundles" below). |
| Android and iOS mobile app | Use `expo.version` in `apps/mobile/app.json`, independent of the desktop release number. EAS builds use the selected commit and profile. Android `versionCode` and iOS `buildNumber` identify individual binaries; EAS manages these remotely. Preview and production builds increment them automatically. |
| Wire protocol | `PROTOCOL_VERSION` is a compatibility contract, not an app release number. Bump it for breaking wire changes and update both clients and the daemon together. Additive features may still require a newer daemon even when the protocol number is unchanged. |

## Update tracks

Desktop installs and self-updating daemons follow one of two tracks, the
`update_track` setting (Settings → About → Update track; stored by the daemon,
shared across the machine network, Stable for new installs):

| Track | Gets | Feed |
| --- | --- | --- |
| Dev | every `vX.Y.Z-dev.N` release, and stable releases | `latest-dev.json` on the rolling `dev-feed` release, plus `latest.json`; the newer wins |
| Stable | `vX.Y.Z` releases, each promoted from a dev build | `latest.json` of the latest GitHub release |

Versions compare as semver: `0.21.0-dev.2` is newer than `0.20.x`, older than
`0.21.0`, and `dev.10` is newer than `dev.9`. Nothing ever moves to an older
version, so a machine switched from Dev to Stable keeps its dev build until a
stable release is newer (the store also refuses a data folder a newer version
upgraded).

**Cut a dev release** (as often as you like, from `main`):

```sh
# Optional: a `## 0.21.0-dev.1` entry at the top of CHANGELOG.md becomes the release notes.
scripts/release.sh 0.21.0-dev.1
```

The tag runs the same release workflow, builds and signing as a stable one.
dist publishes it as a GitHub prerelease (which `releases/latest` skips);
`scripts/updater-manifest.mjs` writes `latest-dev.json` instead of `latest.json`;
and dist's post-announce job `dev-feed.yml` copies that file to the `dev-feed`
prerelease (created on first use; never moved back to an older dev build). Dev
installs read
`https://github.com/Tresnanda/kybern/releases/download/dev-feed/latest-dev.json`.
The gate for a `-dev.N` tag only needs main's latest CI run for the tagged
commit to have succeeded; that run may be filtered, because a bump to a dev
version runs only the jobs its files affect (`scripts/ci-paths.mjs`). Number dev
builds of a version upwards (`-dev.1`, `-dev.2`, …) and move to the next
version's `-dev.1` after its stable release.

**Promote to stable** once a dev build has proven itself:

```sh
scripts/release.sh 0.21.0
```

`release.sh` refuses a stable version unless `main` matches the newest dev tag
apart from version lines and `CHANGELOG.md`: cut one more dev release first if
anything landed since. `--allow-unshipped` overrides that for an urgent fix. The
stable tag needs the full gate below.

### The phone app

The phone app has the same two tracks, per phone (Settings → App updates), and its
own versions. Run everything from `apps/mobile`.

| Track | JavaScript updates | App file (Android) |
| --- | --- | --- |
| Dev | EAS channel `dev` | the prerelease `mobile-android-dev`, or `mobile-android` when that is newer |
| Stable | EAS channel `preview` | the prerelease `mobile-android` |

**An update** goes to Dev, and the same one then to Stable:

```sh
npx eas-cli@latest update --channel dev --environment preview --platform android --message "Describe the fix"
# The group ID is in the output above, and here:
npx eas-cli@latest update:list --branch dev
npx eas-cli@latest update:republish --group <group ID> --destination-channel preview --message "Describe the fix"
```

`update:republish` publishes the same bundle again, for the same runtime, without
building it. Never publish only to Stable: a phone on Dev doesn't look there.

**An APK**, when native parts changed. Raise `expo.version`, commit, then:

```sh
npx eas-cli@latest build --platform android --profile dev
npx eas-cli@latest build:download --build-id <build ID>
node scripts/app-file.mjs dev <path to the APK>
gh release upload mobile-android-dev dist/mobile-android-dev/* --clobber
```

`app-file.mjs` reads the version, version code and channel from the APK and refuses
one that isn't signed with Kybern's certificate. For Stable, build the same commit
with `--profile preview`, run the script with `stable` and upload
`dist/mobile-android/*` to `mobile-android`. The channel is part of the APK, so the
Dev file can't be reused; the runtime is the same, so updates fit both.

The page behind a computer's QR code (`APP` in `services/connect/src/pages.ts`) offers
the Dev file, because Stable's 0.3.0 can't use Connect. When Stable gets 0.4.0, point it
to `mobile-android` and deploy the service.

Android never installs a lower version code over a higher one. A phone that leaves
Dev keeps its APK until Stable's is newer.

## The release gate

The tag-triggered release workflow requires successful main CI for the exact
tagged commit, including every job `scripts/check-release-ci.mjs` lists
(`requiredJobs`: rustfmt, clippy on Linux and macOS, both test legs on Linux
and macOS, Windows cargo check, release checks, and gpuix); a dev tag
(`vX.Y.Z-dev.N`) needs only that run's success. Pull requests and ordinary main
pushes skip the macOS test legs, so only a full run qualifies a stable tag.
A push that changes `[workspace.package].version` to a stable version runs the full suite
automatically. For a release candidate without a
version change, run `gh workflow run ci.yml --ref main` while `main` points at
that candidate and wait for it to pass before tagging. A manual run
qualifies only for its exact commit on `main`; a later commit's checks never
qualify an older tag.
When `main` has moved on to the next version, a stable patch (`vX.Y.Z` with Z above 0) may
come from its own line instead: branch `release/X.Y` from the last stable tag,
bump, push, run `gh workflow run ci.yml --ref release/X.Y`, and push the tag
once that full run passed. It has no prebuild, so the release compiles its
archives. Bring every fix to `main` too.
The gate waits for an in-progress run and blocks
publication on failures, skipped jobs, missing results, or timeout. A test that
failed once and passed on nextest's retry is quarantined (AGENTS.md, "Tests and
checks"): its job succeeds, so it does not block a release, and its `flaky`
issue tracks the fix. A test that fails both attempts still blocks. Publication
also requires both macOS GPUIX bundles to succeed (the Linux and Windows
bundles are betas outside the release run; see "Beta bundles" below). Only the
publishing `host` job waits for that gate; the archives and the Mac bundles
are made while CI finishes. The Mac bundle jobs start once every target's
archive exists (`custom-desktop` needs `custom-dist-archives`), so none holds
one of the five free macOS runners while archives build; `host` waits for
every archive, the bundles and the gate. `scripts/release.sh` waits for CI
before it pushes the tag, so the gate normally passes at once. Renaming or adding a job in `ci.yml` means updating `requiredJobs`
and its test in the same change.

Pull requests and ordinary pushes to `main` run only the CI jobs their files
can affect (`scripts/ci-paths.mjs` lists the paths): a GPUIX-only change skips
the Rust jobs, and a docs-only change skips all test jobs. In a pull request, a
root `Cargo.toml` or `Cargo.lock` change that only moves the workspace version
counts as no change, so a version-bump PR runs only the jobs its other files
need, and the full suite runs once, on the bump's push to `main`. Main compares both
ends of the whole push, including deleted and renamed files. Version bumps on
main, manual runs, and changes to CI selection/setup run the full
suite with the macOS tests; unavailable or incomplete change lists run every
job except the macOS tests. A new push to a pull request cancels its running
checks; `main` runs are never cancelled. A job that already passed for exactly
the same code (the same git tree) is skipped, except in manual runs and the
full run of a stable version bump. Draft pull requests skip the Rust jobs. The `CI` job is red if any
job failed and green when the skipped ones were not needed, so it is the one
check a branch protection rule has to require.

### Beta bundles

The Linux and Windows bundles are betas, and they are not part of the release
run: a release never waits for them. The same tag push starts
`desktop-beta-release.yml` beside `release.yml`. Its bundle jobs
(`desktop-beta.yml`) set up at once, wait for their target's archive in the
tag's Release run (`scripts/wait-artifact.mjs --run`) and package those very
binaries. Once the release is published, its `attach` job uploads every beta
that succeeded and adds its entry to the published `latest.json`
(`latest-dev.json` for a dev release, which it copies to `dev-feed` again)
with `scripts/updater-manifest.mjs --merge`; the macOS entries, notes and date
stay. A failed or late beta only leaves its entry out until it is attached:
re-run that workflow's failed jobs to add it later. `release.yml`'s manifest
job writes only the macOS entries and needs only the Mac bundles and the
Keychain helper check. `scripts/check-release-ci.test.mjs` keeps this wiring.
Before 0.25.1, a failed beta failed the whole release: an Ubuntu mirror outage
in v0.25.0's WPE job held it back until a third attempt.

The Windows installer's WebView2 bootstrapper comes from the `build-deps`
prerelease, pinned by SHA-256 in `apps/gpuix/packaging/windows/webview2.ts`,
not from Microsoft's link, whose file Microsoft replaces every few weeks (that
forced eight follow-up releases up to 0.30.1). The weekly `webview2-watch.yml` uploads
a replaced file there after checking Microsoft's signature and proposes the new
pin; merging it is never urgent. `build-deps` is a prerelease, never `latest`,
and its tag matches no release trigger, like `mobile-android`, `mobile-android-dev`
and `dev-feed`.
Never delete its assets: a release built from an older commit fetches its own
pin. `apps/gpuix/packaging/README.md` has the details.

Every `apt-get` in CI and the release goes through `scripts/ci-apt-install.sh`.
It retries with short timeouts and caps each attempt. If the runner's Azure
mirror does not answer, it switches the sources to `archive.ubuntu.com` and
`security.ubuntu.com` and tries once more. apt's own `mirror+file:` fallback
kept dialling the dead mirror in that outage.

### Prebuilt archives

A release does not compile `kybernd` and `kybern`. `dist-cache.yml` (Dist
prebuild) runs on every `main` push, weekly and on dispatch, and builds every
dist target's archive with `dist-archives.yml`, the same job a release runs:
the same `dist build --tag=v<version> --print=linkage` arguments, runners,
toolchain, profile and environment (RUSTFLAGS included, so Windows keeps its
`/STACK` from `crates/kybern/build.rs`). Both Mac archives build on arm64
`macos-15` runners, one job each: the Intel one is cross-compiled
(`--target x86_64-apple-darwin`, the same deployment target and system
libraries as a native build), and its `--version` check runs the x86_64
binaries under Rosetta. A warm build took about 17 minutes on GitHub's free
Intel image and takes about 10 on arm64. Each target's archive, `.sha256`, dist
manifest and `prebuilt.json` (commit, target, tag, version, dist version,
archive checksum) stay 14 days as the run's `prebuilt-<target>` artifact,
enough for the days between merging a version bump and tagging it. Artifacts
do not count against the 10 GB Actions cache.

dist's own `build-local-artifacts` job is off (`build-local-artifacts = false`);
the release's `custom-dist-archives` job runs `dist-archives.yml` per target
(`scripts/dist-prebuilt.mjs restore`). It accepts only a `push`, `schedule` or
`workflow_dispatch` run of this repository's `dist-cache.yml` for exactly the
tagged commit on `main`, waits up to 30 minutes for one still running, checks
`prebuilt.json` against the release's commit, target, tag, version and dist
version, checks the archive against its checksum, and runs both binaries with
`--version`, which must print the release's version. It then uploads the
archive under dist's own name (`artifacts-build-local-<target>`), so
`build-global-artifacts`, the Mac bundles, `host` (checksums, `sha256.sum`,
installers, `dist-manifest.json`) and the betas consume it unchanged. On a miss
or any mismatch the job logs why as a notice and builds that target exactly
as the prebuild would (5 to 12 minutes; the release is slower but correct). A
release never ships an archive built from another commit.

Both paths restore a Cargo dependency cache per target
(`dist-deps-v1-<target>-…`), keyed by `scripts/dist-prebuilt.mjs cache-key`: the
lockfile, manifests, `[profile]`, toolchain, Cargo config and dist version,
without the workspace version, so a version bump starts warm. Only the
prebuild saves it (never a pull request), and only when the key is new; the
workspace's own crates are dropped first. rust-cache, used before, keyed only
the dependency sections of the manifests, so a `[profile.dist]` change kept
restoring dependencies built with the old profile and cargo rebuilt all 344
crates.

The patched GPUIX addon and WPE WebKit caches still come from `main`
(`gpuix-addon.yml`, `gpuix-wpe.yml`; both run weekly, because GitHub deletes
a cache after seven days without use, and on changes to their inputs). A tag
can restore caches saved by `main` but never another tag's, so release runs
only restore them. The WPE build-dependency install runs on a cache hit too,
because `bundle-wpe.sh` copies libraries from those packages; only "Build WPE
WebKit" running means a cold build. Affected Rust and GPUIX checks on `main`
continue saving their Rust and pnpm caches; PR runs only restore them.

`latest.json` (and a dev release's `latest-dev.json`) lists only the `-gpuix` keys (`darwin-aarch64-gpuix`,
`darwin-x86_64-gpuix`, `windows-x86_64-gpuix`, `linux-x86_64-gpuix`). The plain
`darwin-aarch64`-style keys belonged to the retired Tauri app; releases after
0.18.0 no longer publish them, so Tauri installs stop updating at 0.18.0. The
updater signing secret keeps its `TAURI_SIGNING_PRIVATE_KEY` name, and the
`@tauri-apps/cli` dev dependency of `apps/gpuix` still signs the artifacts
(`signer sign`).

The macOS bundles are code-signed with the self-signed "Kybern Code Signing"
certificate from the `MACOS_SIGNING_P12_BASE64` and `MACOS_SIGNING_P12_PASSWORD`
secrets (`scripts/macos-signing.sh`), so every version keeps the designated
requirement `identifier "dev.kybern.gpuix" and certificate leaf = H"…"`. The
desktop workflow fails without them: an ad-hoc release would ask every user for
their keychain password again. It is not an Apple Developer ID; nothing is
notarized. Keychain access goes through the committed `kybern-keychain` helper
(`apps/gpuix/packaging/keychain/README.md`), which must not change between
releases.

Before running `scripts/release.sh X.Y.Z`, add a matching `## X.Y.Z` entry near
the top of `CHANGELOG.md` with concise, user-visible bullets. Cargo-dist copies
that entry into the GitHub Release, and the desktop updater uses its first bullet
as the announcement summary by default. Add these optional comments inside the
entry when the announcement needs a separate headline or shorter summary:

```md
<!-- kybern-release-title: Short feature headline -->
<!-- kybern-release-summary: One concrete sentence about the release. -->
```

A daemon-only fix is shipped in the next daemon/desktop release. A desktop-only
fix uses that same release unit because desktop bundles its daemon. A mobile-only
fix uses a compatible EAS Update or a mobile build, with no desktop version bump. A change spanning the
clients and daemon may require both release paths; publish the daemon support
before shipping a mobile feature that depends on it.

The desktop release script does not change the mobile app version or start EAS.
Mobile builds and updates are manual. Mobile 0.1.1 enables EAS Update on the
`preview` and `production` channels with fingerprint-based runtime compatibility.
Compatible JavaScript updates download at launch and apply on the next launch;
Settings → App updates also allows an explicit check and restart. Older APKs
need one new install to enable this. Native changes always require a new binary.
See the [mobile update commands](apps/mobile/README.md#eas). Do not introduce mobile
version tags without first narrowing the daemon workflow's broad tag trigger.

`release.yml` is generated by `dist generate` from `dist-workspace.toml`, with
one hand edit that `allow-dirty = ["ci"]` permits: `custom-desktop` needs only
`plan` and `custom-dist-archives`, not `custom-release-ci` (see the comment in
the file). To refresh the
file, remove `allow-dirty`, run `dist generate`, restore the setting, and make
that edit again; `scripts/check-release-ci.test.mjs` fails if it is missing, and
`scripts/check-release-workflow.mjs` (run by CI) fails if the file differs from
`dist generate` anywhere else. It
runs `desktop.yml` as a dist custom job once every target's daemon and CLI
archive exists; that workflow bundles those binaries into the Mac apps,
writes `latest.json`, and hands everything to dist's host job, which creates
the release. Use `dist plan` to check the distribution config and
`dist generate` to refresh the generated workflow after changing it. Run
`desktop.yml` by hand (`workflow_dispatch`) for a dry run of the same path
without publishing: it plans the commit's version, gets the archives exactly
as a release does (dispatch `dist-cache.yml` on the same branch first to have
a prebuild to restore; without one it builds), and bundles the Macs and the
betas. Its `binaries_from` input reuses an existing release's archives
instead.
