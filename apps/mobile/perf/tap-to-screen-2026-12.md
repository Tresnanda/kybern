# Mobile: the delay between a tap and the next screen on Android — 2026-12 (round 16)

Reported in Expo Go on Android: "pressing the thread button from homescreen takes like half a sec". This pass
measures each tap path from the finger to the first frame of the slide, finds where the time goes, and removes the
causes that are ours.

## How it was measured

- Android emulator (AVD `kybern-qa`, API 36 x86_64, 1080×2400 at 420 dpi, 3 cores, `-gpu guest`: software
  rendering, no GPU) running Expo Go 58.0.6, on a shared 6-core host. A second emulator from another task ran
  during the release runs.
- Scratch daemon with 6 projects × 50 idle threads, plus three imported synthetic Claude sessions of 20, 60 and 120
  turns (Markdown paragraphs, a code block and a table per reply). Every thread opened was already on the phone.
- Temporary marks (removed before the commit), all in device milliseconds from `onPressIn`: `press` (onPress
  starts), `pushed` (`router.push` returned), `render`/`commit` (the new page's layout first renders/commits),
  `effects` (its passive effects ran), `uiFree` (a job queued to the UI thread at `effects` ran), `frame` (the
  page's interpolator first saw progress > 0: the first moving frame). React Profiler per page, list header and row
  in the development runs.
- **Dev**: Expo Go against Metro in development mode, as the owner uses it. **Release**: the same Expo Go against
  `expo start --no-dev --minify` (React production build, minified bundle; Expo Go still interprets it with Hermes,
  so it is not an APK's bytecode). Logs read from logcat.
- 3–4 taps per path after one warm-up, driven with `adb shell input`. Medians below; the spread was wide
  (±30 %), mostly from the shared host.
- Not measured: a real phone. A GPU-less emulator mounts and draws views far slower than a phone, so absolute
  numbers here overstate what the owner sees; the ratios are what carry over.

## Results (median ms from the finger to the first moving frame)

| Tap path | Dev before | Dev after | Release before | Release after |
| --- | --- | --- | --- | --- |
| Home → Threads (inbox) | 1845 | 829 | 834 | 393 |
| Home → a thread (cached) | 1280 | 971 | 677 | 551 |
| Home → Tasks | 549 | 643 | 639 | 372 |
| Home → Notes | 812 | – | 328 | 401 |
| Home → Settings | 624 | – | 469 | 434 |
| Inbox "…" → Projects | – | – | – | 651 |

An inbox row opens the same thread page as a Home row; it was checked on screen (cached transcript, formatted, earlier rows reachable) but not timed separately.

Tasks, Notes and Settings did not change (their lists are short or empty in this workload); their differences are
noise. Their release numbers are the floor of a push on this emulator.

Where the Threads tap went, release, before → after: press to `router.push` 0–15 ms (both); push to the page's
render 40–120 ms (both); the inbox's render 360–590 → 150–250 ms; commit to the first frame 150–1070 → 110–170 ms.

## Where the time went

1. **JS before the push: not a cause.** `Tap` → `onPress` → `router.push` takes 0–20 ms on every path. Haptics, menu
   closes and state updates do not wait. The "…" menu already runs its action at once on Android.
2. **The inbox's first render (the main cause).** Each thread row cost about 35 ms to mount in dev (14 rows: 400–500
   ms), and about two thirds of it was `Swipeable` (gesture-handler's `ReanimatedSwipeable`: a gesture detector,
   shared values and animated styles per row). Every row also rendered a second time right after mount because
   `Swipeable` kept its width in state (`onLayout` → `setWidth`): another 120–160 ms of dev time inside the push.
   Without the swipeable, rows cost about 10 ms each.
3. **Mounting on the UI thread.** After the page commits, the UI thread builds its native views before it can run
   the first frame: a job queued to it at `effects` ran 100–500 ms later, and the slide started within about 50 ms
   of that, on every path. Fewer views mounted during the slide shortens this; the rest is this emulator's
   software rendering.
4. **The transition library adds no wait of its own.** `react-native-screen-transitions` requests the open in the
   new page's layout effect, its start is blocked only by shared-element measurement (not used here), and the native
   container is `containedTransparentModal` with `animation: "none"`. No patch was needed.
5. **The thread page** mounted cheaply (60–170 ms) but then reset its own state on mount
   (`setExpandedTurns(new Set())` and friends), which rebuilt every row and re-rendered the transcript inside the
   slide, and the list drew 400 pt beyond the screen before the first frame.
6. **The "…" menu → a page** waits a further 300–450 ms after the UI thread is free: the menu is a `Modal` whose
   close morph keeps the UI thread busy over the new page. Not changed here (menu motion is another lane's);
   making the Android close a short fade, or dropping the morph when the action navigates, would remove it.

Android glass was not a factor: `resolveGlassMode` draws solid surfaces on Android, no blur views.

## What changed

- **`usePageSettled()`** (`src/navigation/PageSettled.tsx`, model in `pageSettle.ts`): false while an Android push
  slides in, true once the library's own progress reaches 1 and the page is not closing; one-way, never a timer.
  `androidPushLayout` provides it for every push page; iOS, sheets and the first route read true.
- **Inbox**: draws the first screenful only (`firstScreenRows`: what fits under the chrome plus one) with a
  one-viewport window while sliding, then its usual 11-viewport window once landed.
- **Swipe actions attach when the page lands.** `Swipeable` draws its row plainly while the page slides, then
  mounts the swipeable. The rows drawn during the slide mount once more after it, which costs less than holding the
  slide back. Its width is a shared value now, so no row renders twice for it. This covers thread, task and note rows.
- **Thread rows** no longer start a spring per row on mount (`Lift`).
- **Thread page**: the reset on a thread change no longer runs on mount; the transcript draws the screenful at its
  end while sliding (`drawDistance` 0) and 400 pt beyond once landed. The cached transcript is still in the first
  render; older pages still load on scroll as before.

`tests/page-settle.test.mjs` covers the settle rule (lands at 1, never while closing, one-way through a back
swipe), the first-screen row count and the list window.

## Not changed, and why

- **The 100 ms target** is not met on this emulator for any push: even a near-empty page (Notes) takes 230–520 ms,
  all of it native mounting under software rendering. A phone with a GPU mounts and draws several times faster; the
  owner's Threads tap should now feel about half as delayed as before, with the inbox's rows present in the first
  frame. A device or APK measurement is the next check.
- **Home's re-render on a row press** (about 50–100 ms in dev, from the press-in prefetch updating app state):
  Home is another lane's file this round.
- **FlashList/LegendList for the inbox**: the cost was in each row, not in the list.

## What the owner should feel

- **Threads from Home** starts sliding in about half the time it did, with the first screen of rows already drawn;
  the rest of the inbox fills in after it lands. Swipe a row as soon as the page is still.
- **Opening a thread** starts sliding a little sooner and shows the cached conversation at its end on the first
  frame.
- **Expo Go** stays slower than an installed build: the same pages took about twice as long in the development
  bundle as in the production one here.

## Follow-up: the two leftovers (2026-12-07)

- **"…" item → page (Android).** Choosing an item now runs its action at once and fades the menu away in 100 ms
  (`menuChoice` in `src/ui/menuModel.ts`, `exit="fade"` on `MorphingMenu`) instead of morphing it back into its
  trigger, so no morph runs on the UI thread over the new page's first frames. The shape stays still while it fades;
  the surface is opaque on Android, so nothing fades glass. A plain dismiss (tap outside, back) keeps the morph. iOS is
  unchanged: it morphs back and runs the action once UIKit has dismissed the menu. `tests/menu-dismissal.test.mjs`
  checks that a chosen item's close is one fade of at most `CHOSEN_EXIT_MS` and that a dismiss still springs.
- **Home row → thread.** The cause of Home's 50–100 ms re-render was not the prefetch: a run of the real runtime
  (the `first-paint` harness, with `warmThread` and the page answered) published nothing to the app store or the
  machine hub. The re-render came from Home's own focus state. `useFocusEffect`'s cleanup called
  `setFocused(false)` when the pushed page blurred Home, which rendered all of Home during the slide. The prefetch
  effect depended on that state. Focus is a ref now; on a return to Home the focus callback re-runs the prefetch and
  the sent-message hand-off. `tests/home.test.mjs` fails if the blur cleanup sets state again.
- **Not measured on the emulator.** `kybern-qa` was in use by another task during this pass, so there are no
  before/after timings. The expected gain is about 300–450 ms off "…" → page and Home's re-render (50–100 ms in dev)
  off a Home row press.
