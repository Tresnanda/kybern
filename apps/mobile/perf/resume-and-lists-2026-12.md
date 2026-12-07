# Mobile: the offline flash on resume, cold start and list rows — 2026-12

Reported on an Android phone in Expo Go (SDK 58) over Tailscale, paired with several machines: every return from
another app said "this machine is offline", and lists loaded slowly and left blank space on a fast scroll.

## Offline on resume

Android and iOS suspend the app in the background and its sockets die with it. On return the client was already
`reconnecting` (often deep in its backoff after failures while suspended), and Home, the thread header and other
machines' rows treated anything but `open` as offline.

- `KybernClient.checkConnection({ resume: true })`: a dropped connection reconnects now instead of after its backoff,
  an attempt stuck from before the suspension starts again, and an open-looking socket (iOS keeps the object) must
  answer `daemon.info` within 3 s instead of the heartbeat's 10 s, or it is replaced without delay.
- `state/reconnectGrace.ts`: each machine is `live`, `settling` (4 s after a drop or a return: nothing is shown, its
  lists stay as they were), `reconnecting` (a quiet "Reconnecting to …" line) or `offline` (not back within 15 s, the
  client's own open timeout; at once when revoked, paused or unpaired).
- The hub feeds every machine to it and gives all of them a fresh grace on resume. `MachineSet.holdLive` keeps a held
  machine's rows un-greyed in `merged()`; routing and requests still see the real status.

## Cold start to first rows

Node harness over the state layer (`runtime.boot()` with six saved machines, 300 cached threads each, SecureStore
delayed per call to stand in for Android Keystore). Time from `boot()` to the first non-empty merged list:

| SecureStore per call | Before | After |
| --- | --- | --- |
| 0 ms | 78 ms | 30 ms |
| 25 ms | 369 ms | 78 ms |

Before, 17 secure reads ran one after another before the cache file was opened; now the cache loads beside 10 reads,
the tokens are read together, and the hub's first load shares boot's read of the saved machines.
`tests/cold-start.test.mjs` holds the token reads back and checks the cached rows are already listed.

## List rows

- Each screen rebuilds its `ThreadRowContext` on every list change, and rows compared it by identity: one thread's
  update, an activity tick or a machine status re-rendered every mounted row (30 of 30 in
  `tests/thread-row-memo.test.mjs`; now 1). Rows also subscribed to the whole app state; now only to its activity.
- `ProviderMark` parsed its SVG XML per mounted row (0.05 ms with JIT, 0.16 ms without, on a desktop CPU; Hermes on
  a phone is slower again). Marks are parsed once per ink.
- The Threads inbox keeps 11 viewports rendered (`windowSize`, was 7): five screens ahead instead of three before a
  fling outruns row mounting.
- Merging lists is not the cost: `buildLists` + `filterThreads` + `inboxItems` over 6 × 300 threads take about 2 ms
  together on a desktop with JIT.
- Not changed: `getItemLayout` (rows grow with text size and helper disclosures, so a fixed height would misplace
  them), and the transcript's `drawDistance` (follows T3 Code's feed).

## Development builds

Expo Go runs a development bundle: React's development build, no minification, and Metro over the network. Rendering
is several times slower than a release build, so blank space on a fling there overstates what an APK shows. The
resume and cold-start changes are independent of the build type. No device frame timings were taken for this note.
