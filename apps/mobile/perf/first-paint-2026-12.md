# Mobile: every screen paints from the phone's copies on its first frame — 2026-12 (round 9)

The owner uses Expo Go (SDK 58) on Android over Tailscale, paired with about six machines and hundreds of threads,
and asked for data to load as if it were hard-coded. This pass builds on `instant-load-2026-11.md` (disk copies,
list cursor, prefetch of the top rows) and `resume-and-lists-2026-12.md` (cold start to cached rows, resume grace).

## How it was measured

`perf/first-paint.mjs` runs the phone's state layer (`runtime.ts`, the machine hub, notes, tasks) in Node against a
fake daemon. A seed process opens two threads and writes the phone's real cache files (`kybern-machine-cache.json`,
`kybern-list-cache.json`, `kybern-transcripts.db`) to a scratch folder; every measured run is a new process that
boots from them, as a cold start does.

- Workload: one machine, 6 projects, 300 threads, 40 notes, 60 tasks; a thread page of 60 turns (360 rows, about
  250 KB as saved).
- Network: every reply delayed by one RTT plus its size over the link's throughput, in order per socket; the
  WebSocket upgrade costs 1.5 RTT. SecureStore waits 25 ms per call (Android Keystore). expo-sqlite is played by
  `node:sqlite`, its async calls answering on a later tick.
- Median of 5 cold processes, desktop CPU with JIT. Times in ms from `boot()`, or from the open of a thread.
- Not measured: rendering (no React Native in Node), Hermes speed, Expo Go's bundle evaluation, device frames.

`node --experimental-strip-types perf/first-paint.mjs --rtt 80 --mbps 10` (defaults) reproduces it.

## Results

Tailscale direct (RTT 80 ms, 10 Mbit/s):

| Screen / path | Phone's copy, before | after | Machine's answer, before | after |
| --- | --- | --- | --- | --- |
| Home, Threads, Projects, Settings → Machines rows (cold start) | 70 | 44 | 578 | 464 |
| Notes, Tasks (cold start) | 92 | 66 | 498 | 385 |
| A thread saved on the phone, opened | first render empty, rows 55 ms later | rows in the first render | 338 (first page read again) | 12 (already caught up at launch); 102 by cursor resume alone |
| A thread never opened on the phone | – | – | 283 | 294 (one page over the link) |
| Socket open (`daemon.info`) | | | 326 | 302 |

Relay path (RTT 200 ms, 3 Mbit/s):

| Screen / path | Phone's copy, before | after | Machine's answer, before | after |
| --- | --- | --- | --- | --- |
| Home, Threads, Projects, Machines rows | 72 | 44 | 1284 | 1058 |
| Notes, Tasks | 90 | 66 | 1035 | 807 |
| A saved thread, opened | empty, rows 49 ms later | rows in the first render | 881 | 12 (caught up at launch) |
| A thread never opened | – | – | 833 | 843 |

The saved thread's first render costs one synchronous read: 2–10 ms for the 250 KB record here. Hermes without JIT
is slower; expect tens of milliseconds on a phone, paid once per thread on the push that opens it.

## What changed

- **The saved transcript is in the first render.** `useThreadValue` reads the thread's disk copy synchronously
  (`readSavedSync`, expo-sqlite's `getFirstSync`) before its first `useSyncExternalStore` read, so the screen never
  draws empty and fills in a frame later. A thread with no copy is looked up once per session. Listeners hear of it on
  the next batched notify, never during a render.
- **expo-sqlite is in the main bundle.** It was an `import()`: Expo Go's development server bundles those lazily, so
  the first transcript read after each launch waited for Metro to build and send a chunk over the network. It is now a
  synchronous `require` in `sqliteModule.ts` (a build without the native module still only loses the caches). This
  only affects Expo Go and development builds; release bundles never split it.
- **Lists, notes and tasks are read beside the event subscription.** The first open of a connection reads them at
  `open` instead of after `events.ready`, one round trip sooner. The read after `events.ready` then asks only for rows
  changed since (`threads.list { since_seq }`), so nothing in between is lost and unchanged rows keep their objects.
  A reconnect still waits for its replay, so old events never land on newer lists.
- **A cold start resumes saved threads from their cursor.** Daemons of 0.22.0 and later answer `as_of_seq`; the phone
  only learned that from a `threads.get` in the same session, so the first open after a launch read the whole first
  page again. It now trusts the daemon's version. The thread on screen at the first connection also catches up through
  `ensureThread` (cursor) instead of `loadThread` (page).
- **Likely threads are caught up at launch and on return** (`warmLikelyThreads`, after each ready refresh): threads
  waiting on the person, then running ones, then the last opened (this session, else the disk copies' last use), at
  most four, through the existing prefetch queue (six wishes, two at a time, skipping current and away threads).
  The queue now catches up threads with a disk copy from their cursor instead of reading a page.
- **A finger on a row starts its thread** (`Tap.onPressIn` → `warmThread`): its saved copy goes into memory and the
  queue puts it first, before the press ends. A scroll that touches rows only queues them, within the same bounds.
- **Agents and model catalogs are kept per machine** in `kybern-list-cache.json` (`providers`), so the composer's agent
  and model show on the first frame of a launch and for an away machine, then the machine's answer replaces them.
- **Notes reopen at once**: the last 40 notes opened this launch stay in memory (`savedNotes`). Typing before the
  fresh read lands is safe: the draft keeps the revision it was written against, so a newer copy is a conflict.
- **PR sheet files**: the last 20 file pages (keyed by head commit) stay in memory; a reopened sheet shows them at once.
  The sheet's header and status already came from the card's in-memory entry.
- **Pin, archive and unarchive show at once** (`mutateThread`): the row changes before the machine answers, the
  answer and the refresh after it reconcile it in place, and a refused write puts it back. They used to wait for the
  write and a list refresh (two round trips).
- **Boot**: the saved machines and the active choice are read from SecureStore together (one secure read less before
  the cached rows).

## Storage and bounds

| Data | Where | Bound |
| --- | --- | --- |
| Opened transcripts | `kybern-transcripts.db` (expo-sqlite) | 64 threads / 64 MB LRU, 400 rows per thread (unchanged) |
| Projects and threads per machine | `kybern-machine-cache.json` | 300 threads, 1 MB per machine (unchanged) |
| Notes, tasks, agents per machine | `kybern-list-cache.json` | 500 items and 1 MB per kind, 8 machines |
| Transcripts in memory | `ThreadCache` | 12 threads / 16 MB (unchanged) |
| Notes in memory | `savedNotes` | 40 |
| PR file pages in memory | `prLinkStore.ts` | 20 |
| Prefetch | `threadWarmth.ts` queue | 6 wishes (top rows first, then up to 4 likely), 2 at a time |

Removing a machine wipes its records in every file and clears the notes in memory; credentials stay in SecureStore.

## Not changed, and why

- **Module loading.** The Android release bundle (7–8.5 MB of Hermes bytecode depending on export flags, 2,420 modules) is dominated by React
  Native, expo-router and Reanimated. Hugeicons is 127 small per-icon modules (109 KB of source); Mermaid is a thin
  WebView wrapper; there is no heavy Markdown or diagram library to defer. Splitting screens would make Expo Go fetch
  each chunk from Metro on first use, which is the delay removed above.
- **FlashList.** Merging and filtering 6 × 300 threads takes about 2 ms (previous pass), the inbox already renders 11
  viewports ahead, and nothing here showed the list as the bottleneck; the transcript keeps its bounded history.
- **Read, star and send** were already immediate (local read state, local favourites, the new-chat outbox).

## Daemon change worth considering (not built)

WebSocket compression (`permessage-deflate`). The newest 400 events of a real long thread are 120 KB as JSON and
20 KB deflated (6×). At 3 Mbit/s a 250–500 KB first page spends 0.7–1.3 s on the link; compressed, about 0.1–0.2 s.
It is negotiated per connection, so clients without it keep working. To check first: whether React Native's Android
WebSocket (OkHttp) offers the extension; iOS's SocketRocket does not.

## What the owner should feel

- **Expo Go**: a thread opened before shows its conversation in the same frame the screen slides in, including the
  first one after a launch (no Metro round trip any more). Threads waiting on you, running ones and the last opened
  are usually caught up before you tap them. The composer shows its agent and model at launch. Fresh lists arrive one
  round trip sooner. Rendering is still the development build's: slower than an APK, and the bundle itself takes
  seconds to evaluate before any of this runs.
- **Release build**: the same data paths, with React's production build and Hermes bytecode, so the first render and
  the read before it are cheaper again. No device timings were taken in this pass; use the dev kit's Load timings
  (`state/devTiming.ts`) with the workloads in `instant-load-2026-11.md` to confirm on the phone.
