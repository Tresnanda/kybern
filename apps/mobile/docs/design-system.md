# Kybern mobile design system

The bar is an app Apple could have shipped: restraint, one clear hierarchy per
screen, consistent spacing, real materials, native controls on iOS, and custom
themed controls of the same quality on Android. Everything below lives in
`src/ui/` and `src/components/liquid/motion.ts`. Don't hand-roll rows, menus,
sheets, buttons, toasts, colors, sizes or radii in screens; if the kit lacks
something, add it here first.

See every primitive live in the dev-only gallery: `exp://<host>:<port>/--/dev-kit`
in Expo Go (or `kybern://dev-kit` in a dev build). Release builds redirect home.

## Tokens (`src/ui/theme.tsx`)

### Type

`<T variant=…>` applies the role and a Dynamic Type ceiling (`maxScale`): 200 %
for `body`, `prose`, `callout`; 160 % for everything else. Text inputs always
set `letterSpacing: 0`.

The reader's in-app text size (Settings → Appearance, 85–135 %, stored on the
device) multiplies the table below; the system font scale applies on top. `T`
scales its role and any `fontSize`/`lineHeight` in its `style`. Anything else
that sets type (a `TextInput`, a raw `Text`) reads `useType()` for the scaled
roles or `scaleFont`/`scaleLine` from `ui/textScale.ts` with `useTextScale()`.
Icons, hit targets and bar heights do not scale.

Weight carries the hierarchy (round 16, the owner: "we are not using Bold
enough"): titles bold with negative tracking per size, section headers bold in
ink, row titles medium, reading text regular. The roles live in
`src/ui/typeScale.ts` (pure; `tests/design-system.test.mjs` checks the
hierarchy) and `theme.tsx` adds the two monospace roles.

| Role | Size/line | Weight | Tracking iOS (SF) | Tracking Android (Inter) | Use |
|---|---|---|---|---|---|
| `largeTitle` | 34/41 | 700 | −0.7 | −0.74 (Display Bold) | Home's greeting, the welcome, large page titles |
| `title` | 28/34 | 700 | −0.5 | −0.59 (Display Bold) | One per screen: Settings, a note, a task, Connect |
| `headline` | 20/25 | 600 | −0.3 | −0.33 | In-page headers, empty-state and dialog titles |
| `sectionHeader` | 17/22 | 700 | −0.2 | 0 | `SectionHeader`, inbox shelves, Settings/Notes/Tasks groups, `Group`, sheet sections; always `ink` |
| `count` | 15/22 | 400, tabular | 0 | 0 | The number beside a section header, in `muted` |
| `rowTitle` | 17/22 | 500 | 0 | 0 | The primary line of a thread row (inbox, Home) |
| `body` | 17/26 | 400 | 0 | 0 | Fields, plain text |
| `prose` | 17/26 | 400 | 0 | 0 | Long reading: Markdown, answers, note bodies |
| `callout` | 16/24 | 400 | 0 | 0 | Task titles, criteria |
| `subhead` | 15/21 | 400 | 0 | 0 | Row subtitles and reply previews, toasts |
| `label` | 15/21 | 500 | 0 | 0 | Buttons, chips, menu rows, filter values |
| `footnote` | 13/19 | 400 | 0 | 0 | Meta lines, captions under titles |
| `caption` | 13/19 | 400 | 0 | 0 | Status labels, times, badges |
| `code` | 13/19 MONO | 400 | — | — | Commands, paths, branches in rows |
| `mono` | 13/21 MONO | 400 | — | — | Code blocks |

- Section headers outrank their rows by weight (700 over the rows' 500 at the
  same 17 pt) and by space (24 pt above, 4 pt below). Rows stay medium: at
  semibold a 20-row inbox reads as twenty headings.
- The bento's numeral is `largeTitle` in **semibold**, one weight under the
  greeting: the 40 pt light numeral read as a second display style beside the
  bold headings. Tile counts ("Running 1") are regular, tabular, secondary.
- Nothing under 18 pt is lighter than 400; light (300) exists only at 28 pt and
  up and nothing in the scale uses it now.
- Large text: every role scales with Dynamic Type (ceiling 160 %, reading text
  200 %) and the in-app text size; the greeting shrinks to fit one line
  (`adjustsFontSizeToFit`, 80 %), section headers truncate to one line with the
  count kept.

**Android font.** iOS draws the system SF font. Android draws Inter (SF Pro may
not ship off Apple platforms): `@expo-google-fonts/inter` 400/500/600/700 and
Inter Display Light/Medium/SemiBold/Bold (rsms/inter 4.1, OFL, `assets/fonts`)
for 28 pt and up. Android doesn't choose a weight inside a custom family, so
`src/ui/fontFamily.ts` maps each `fontWeight` + `fontSize` to its own family
(at 28+: 400 and lighter Display Light, 500–700 their Display faces, so bold
titles are Inter Display Bold; Light never goes below 28) and sets size-specific tracking (0 below 20 pt, then
−0.017 to −0.022 em, replacing the negative values tuned for SF). Import `Text`
and `TextInput` from `src/ui/Text.tsx`, never from `react-native`
(`tests/fonts.test.mjs`); a nested span keeps its parent's face unless it sets a
weight, and MONO stays monospace. `src/ui/fonts.tsx` holds the splash screen
until the faces load. No italic faces ship: Android slants Regular.

`display` and `heading` are deprecated aliases of `largeTitle` and `headline`.
`MONO` is SF Mono on iOS (`ui-monospace`) and `monospace` on Android. Numbers in
rows use `fontVariant: ["tabular-nums"]`.

### Space, gutter, radius

`space = { 2xs 2, xs 4, sm 8, md 12, lg 16, xl 24, 2xl 32, 3xl 48 }`. Inside a
group things sit `sm` apart; groups sit `2xl` apart. Page edge: 24 pt on every
page (the September edge: lists, search fields, filter chips, boards, bottom bars),
content max width `CONTENT_MAX_WIDTH` 760.

`radius = { xs 6, sm 10, md 14, lg 20, xl 28, full }`. Nested radii are
concentric (inner = outer − padding):

| Surface | Radius |
|---|---|
| InsetGroup, 48 pt buttons, multi-line fields, menu-row highlight, toast action | `md` 14 |
| Menus, toasts | `lg` 20 |
| Android sheets, dialogs | `xl` 28 |
| Search field | `sm` 10 |
| 36–44 pt buttons, chips, segmented track | `full` |

### Colors (light / dark)

| Token | Light | Dark | Use |
|---|---|---|---|
| `background` | #FFFFFF | #181818 | Plain pages and lists |
| `grouped` | #F2F2F7 | #111111 | Pages of InsetGroups (settings, task page, sheets) |
| `surface` | #FFFFFF | #202020 | InsetGroup, menus, sheets |
| `card` | #F4F4F5 | #232325 | A block lifted off `background` |
| `raised` | #F2F2F2 | #2B2B2B | Fields, chips, pressed rows, toasts |
| `ink` / `secondary` / `muted` | | | Text tiers; row titles are always `ink` |
| `line` | #E5E5E5 | #333333 | Hairlines |
| `accent` / `accentSoft` | | | Tint; tinted buttons |
| `prominent` / `onProminent` | #1A1C1F / #FFF | #E9E9EB / #141414 | The one commit button |
| `negative` / `negativeSoft` | | | Errors, destructive text |
| `warning` / `warningSoft` | | | Stale or conflict notices (not errors) |
| `scrim` / `scrimLight` | 32 % / 20 % black | | Under sheets / under menus |
| `chrome` | 72 % background | | Tint over bar blur |

Status hues for glyphs come from `taskColors()` in `TaskGlyphs.tsx`.

## Primitives

### `T`, `Icon`, `Tap`, `IconButton` (`primitives.tsx`)

- `Icon` defaults to 21 pt; row icons use 20. iOS draws the SF Symbol, Android
  its Hugeicons glyph from `icons.ts` (stroke rounded, 1.5 units from 18 pt and
  heavier below so small glyphs keep a 1 pt line, drawn 8 % larger for optical
  parity, `.fill` symbols with a closed shape filled). Icons are decorative; the
  control carries the label. No sparkle, star or magic-wand glyphs, ever (owner
  rule, 2026-12): skills are a book, pinned models a pin, the automatic
  permission a checked shield, an agent the head (`brain.head.profile`);
  `tests/banned-icons.test.mjs` fails on any of them.
- `Tap` is the only pressable. `feedback`: `"scale"` (default, buttons: 0.96,
  no fade), `"highlight"` (rows: `raised` background, 80 ms in / 200 ms out),
  `"none"`. Column layouts are centered; `flexDirection: "row"` keeps its own
  alignment. Minimum target 44 pt; grow small visuals with `hitSlop`.
  `onPress`/`onLongPress` receive the press event. `pressScale` changes the
  shrink (0.97 for a card); `actions` adds screen-reader actions for controls a
  reader can't reach inside it (a card's ↗, its long-press items).

### `Button`

`role`: `prominent` (one per screen, the commit: Connect, Start, Save),
`tinted` (default; secondary commits), `plain` (header actions, inline “New”,
“See all”; flush, no fill), `destructive` (red text, no fill). `size`: `large`
48 pt (forms, sheets, bottom bars), `medium` 36 pt, or `small` 32 pt (inline
actions under a message; the target grows to 44 pt). Never a white or red slab;
a red fill exists only inside a confirmation. Full-width buttons only in forms,
sheets and bottom bars, never mid-reading or in menus. `capsule` is the answer on
a panel or in a sheet's card: fully round, `ink` on `background` when it is the one
that goes on, a quiet fill when it is not.

### `Field`, `SearchField`, `ListSearch` (`primitives.tsx`, `Search.tsx`)

- `Field`: label (`label` role), 48 pt input on `surface` with a hairline,
  `md` radius, error in `footnote negative`. `variant="code"` is the pairing
  code: MONO 28 pt tabular, `oneTimeCode`, no letter spacing.
- `SheetSearch` (`Search.tsx`): the compact search at the top of a sheet or short
  list, a 36 pt `raised` capsule (34 in the model sheet) with a 15 pt magnifier and
  a clear button, no label above it (the placeholder is its spoken name).
- `Row compact` (`primitives.tsx`): the sheet row, 48–52 pt: 20 pt glyph, 15 pt
  title, 12 pt detail, a `raised` highlight that bleeds 12 pt past the text edge.
  `accent` tints an action row ("+ Add project"). A choice shows its check; the
  others show nothing (pass `trailing={<View />}`), never a chevron.
- `ListSearch`: on iOS configures the native header search bar (render it in a
  screen with a native header and a `contentInsetAdjustmentBehavior="automatic"`
  scroll view; on iOS 26 it sits at the bottom toolbar). On Android it renders a
  `SearchField` (44 pt `raised`, `sm` radius, clear button) where you place it.

### Lists (`List.tsx`)

```
┌ InsetGroup (surface, radius md) ──────────────────────────────────────────┐
│ 16 [lead 28] 12 [Title 17 ink ……………] 8 [meta 15 muted] [›|✓|value ⌄] 16 │ ≥ 44
│                 [Subtitle 15 secondary, 1–2 lines]                         │
│                 └ hairline starts at the title edge (56, or 16) ──────────│
└───────────────────────────────────────────────────────────────────────────┘
```

`ListRow` props: `title`, `subtitle`, `leading` (an `IconName` or any 28 pt node:
`StatusGlyph`, `ProviderMark`, `ProjectDot`), `meta`, `value` + `valueMenu`
(a value that opens a menu, e.g. Effort), `checked` (selectable option, accent
check), `chevron` (push), `trailing` (a `Toggle`), `selected` (sidebar/rail:
`accentSoft`), `destructive`, `onPress`, `menu` + `menuTitle` (long-press
actions), `swipe` ({`leading`, `trailing`} actions), `separator` (plain lists).

- `InsetGroup` draws separators between its rows (none after the last). Plain
  lists (Notes, Tasks, Threads) use `ListRow` without a group, full width (the
  row pads 16), with `ItemSeparatorComponent={() => <ListSeparator leading />}`.
- `SectionHeader`: `title`, `count`, one text `action` (“New”), `open` +
  `onToggle` for collapsible groups (rotating chevron), `inset` to align with
  rows inside a group, `first` to drop the top padding. `SectionFooter` explains
  a group in `footnote muted`.
- `DisclosureRow`: “Thread notes 3 ›” inside a list, aligned to the text edge.
- Swipe actions: `{ title, icon, tone: accent|positive|negative|neutral,
  onPress, full? }`. Notes: leading Pin, trailing Delete (full). Tasks: leading
  Done (full), trailing More + Delete. Threads: trailing Archive. A full swipe
  past 60 % commits the outermost action (light haptic at the threshold, medium
  on commit); pair destructive commits with an Undo toast.
- Row titles are always `ink`; an untitled item uses its first line.

### Menus (`ActionMenu.tsx`, `menuModel.ts`)

One item model: `{ title, icon?, onPress?, destructive?, checked?, disabled?,
subtitle?, children?, inline? }`. `children` is a submenu; `inline` shows them as
their own section. A trailing destructive run is set apart automatically. No
Cancel item, ever. On Android an action runs the moment its item is chosen and the
menu fades away in 100 ms instead of morphing back (`menuChoice` in `menuModel.ts`),
so a page it pushes is never held up; iOS morphs back and runs it once the menu has
closed, so a sheet or alert can present. A plain dismiss morphs back on both.

**One menu path.** Every item menu, on both platforms, is presented by
`useMenuSurface()` in `ActionMenu.tsx`, and so opens and closes with the
thread "…" menu's motion (the owner's pick, round 16). The triggers are thin
wrappers over it:

| Trigger | Component |
|---|---|
| Long-press a row | `ListRow menu`, or `<ContextMenu items>{({ onLongPress, open }) => row}</ContextMenu>` |
| The glass "…" circle (thread menu, page headers, sidebar) | `<GlassMenuButton items label />` (`glass/PageChrome.tsx`) |
| Tap a “…”, a value, a chip, a capsule (space picker values, composer project/machine/workspace capsules, model pills, PR state) | `<MenuButton items label>` (children = custom trigger) |
| A custom trigger (the header space pill, the PR sheet's "…" and merge ⌄) | `const menu = useMenuSurface()`, `menu.show({ items, origin, sourceIcon \| source })`, `menu.element`, `GLASS_HIDDEN` on the trigger while `menu.active` |
| Header buttons + “…” | `<HeaderActions buttons menu />` (uses `MenuButton`) |

The presenter fixes the props, so no call site picks its own: `placement="auto"`,
`MENU_WIDTH` (248), the trigger redrawn on the surface (`sourceIcon` for a
glyph, `source` for a chip's or value's content), the same springs open and
closed, and the trigger hidden at `GLASS_HIDDEN` (0.02 opacity, so iOS glass
keeps its layer) until the menu has fully closed. Never render `MorphingMenu`
for a menu of items (`tests/design-system.test.mjs` checks): only the
composer's attachment "+" (its bounded `attachment` return hands off to a
picker) and send-mode menus, which aren't item menus, use it directly.

Themed menu (MorphingMenu + MenuPanel): opaque `surface` on Android, 248 pt
wide, radius 20, 6 pt padding, `scrimLight` scrim (20 % light, 36 % dark);
optional title naming the object; 48 pt rows with a 20 pt icon or `leading`
mark (a `SpaceTile`), `subhead` labels, accent check, chevron for submenus;
submenus replace the list in place with a “‹ Status” back row while the surface
morphs to the new height; hairlines between sections; destructive rows in red
text. Imperative use: `useMenuSurface().show({ items, origin })`.

Anchoring and motion:

- Measure triggers with `measureTrigger(view, rect => …)` (`src/ui/measure.ts`),
  never `measureInWindow`: on Android React Native subtracts the status bar from
  `measureInWindow` while the menu's Modal draws from the screen top, which put
  every menu one status bar too high. MorphingMenu adds `useOverlayOffset()`
  itself.
- A long-pressed row (`ContextMenu`) dims the screen (`scrimLight`) and is
  redrawn above the dim, highlighted, at its own place (`lifted`), so it reads
  as lifted over the list like iOS; the copy fades with the dim and hands back
  to the real row as the menu closes.
- A button's menu drops 6 pt below it (above when there is less room), aligned
  to the trigger's edge on its side of the screen, clamped inside the safe area.
  A long-pressed row opens at the finger. The trigger stays visible.
- The silhouette starts at the trigger (a 44 pt capsule under the finger for a
  row): centre on `MASS`, size on `SIZE`, corners from the trigger's radius to
  20. Its outline (shadow, hairline; the opaque surface on Android) trails on
  `TRAIL` and stretches toward where the surface came from (`gooeyLag`): a
  short tail out of the trigger on open, a swell as it drains back on close.
  The material stays opaque from the trigger to the open menu and back, with
  the trigger (glyph or custom content) redrawn on it, fading in over the last
  quarter of the return while the real trigger is hidden under it, the same
  for a "…", a value and a chip. (Custom triggers used to drop the material a
  fifth of the way home: the surface vanished mid-contract.) Only a
  long-pressed row, which has no trigger to return to, lets the material
  condense out of and thin back into the row. Text never scales; Reduce Motion
  cross-fades.
- Spaces in a menu use `leading: <SpaceTile size={20} />`. Native iOS menus
  can't draw views: give them `nativeIcon` (the space's letter, `p.square.fill`).

`HeaderActions` uses `Stack.Toolbar placement="right"`, which owns the whole
trailing side on iOS: put every trailing control in it.

Status and priority: `statusMenuItems(task)`, `priorityMenuItems(task)`;
notes: `noteMenuItems(note, opts)`; tasks: `taskMenuItems(task, opts)`; threads:
`threadMenuItems(thread, opts)` (`src/features/*Actions.ts`).

### Confirmations (`Alert.tsx`)

`confirm({ title, message, confirm, destructive, onConfirm })` — irreversible
actions only (Delete forever, Remove project). The title names the object
(“Delete “Project brief” forever?”), the button repeats the verb. iOS: the native
two-button alert. Android: the themed dialog (radius 28, `title` heading, text
buttons end-aligned in a row: Cancel `secondary`, action `accent`, destructive
`negative`). Prefer Undo for anything restorable. `Alert.alert` stays for
errors and acknowledgements, never for menus.

### Sheets (`Sheet.tsx`)

Sheets are routes. Give the screen `sheetOptions({ detents })` in
`app/_layout.tsx`. iOS: native `formSheet` with grabber and detents. Android:
`AndroidSheet` — one opaque surface in the page's colour, top radius 28, `scrim`,
and the iOS layout: a grabber (tap or TalkBack toggles the two heights), a
centred 17 pt title and the glass Done pill. The sheet follows the finger: its
height moves between the two detents (rubber-banding 48 pt past the full one),
and below the smaller one it slides down toward dismissal. Where the release
would come to rest picks the detent (`project`: inertia), so a short flick
commits; past about a third of the smaller detent below it, it closes, with the
release velocity carried into the close (momentum). A release with energy
(over 300 pt/s) settles with `RECOIL` (0.8 damping, 400 ms) from the finger's
speed, one without on a critically damped spring; reaching the full height
gives a light haptic. The liquid-gooey outline lags on entry and drag. A
sheet opened by a tap rises critically damped (`sheetRise`), so it never shows
taller than it rests; a fitting sheet's content is laid out only once the
sheet has its width, so its first measure is its real height. The
grabber and header drag it; content lends that drag to its own header with
`SheetDragArea`, and a list drags it from its top with `SheetScrollArea` (down
toward the smaller detent or dismissal, up while the sheet can still grow; the
list is held at its top meanwhile and scrolls again once the sheet is full).
The header sits on that same surface: no second colour, no divider. It floats
over the content: the content runs `SHEET_EDGE` (16 pt) up under it and, when
scrolled, dissolves into the sheet's colour (`ProgressiveEdge`, fade only) under
the grabber and Done pill instead of being cut by a line. `SheetTitle` starts
16 pt lower on Android, so at rest the title sits clear of that fade; content
without a `SheetTitle` needs at least 16 pt of top padding. A sheet on a grouped page sets `headerStyle: { backgroundColor:
colors.grouped }`; the Android sheet reads it as its surface colour. Lists of
more than ~6 actions, or grouped actions, are sheets, not menus.

A short sheet (permissions, usage, a rename, the network check, Choose project,
Move note) fits its content: `<FitSheet title doneLabel>` from `PageChrome`
asks for the `fitToContents` detent itself, so it also fits on a route
registered with the ordinary sheet detents (no empty gap under Done). Inside it:
a `SheetSearch` only when the list is long enough to need one (Choose project
from six projects), `Row compact` rows, and an add action as one more accent row,
not a 52 pt button. The title sits in the header beside Done (17 pt
semibold, centred), not as a large heading. iOS: the form sheet's
`fitToContents` detent with no native header; `FitSheet` draws the title row.
Android: `AndroidSheet` sizes the surface to the content height `FitSheet`
reports (`useSheetFit`), capped at the full height (the content scrolls past
that), with no larger detent to grow to.

### Toast (`Toast.tsx`)

`showToast(text, action?)` from anywhere (host mounted in `_layout.tsx`), or
`<Toast text action onDismiss bottom>` for screen-owned state (tasks, notes).
A floating glass capsule (`GlassSurface`) with ink text and one action as a
`well` pill. The action's `label` is its spoken name when the short title
loses detail (`{ title: "Undo", label: "Undo delete" }`, "Open" → "Open run"). Pass `bottom` when a bottom bar or the iOS 26 bottom search bar is
present so it sits above them.

### Empty states

`<Empty icon title detail action />` is the screen-level state, Apple's
"content unavailable": centred in the free space (give the scroller or page
`flexGrow: 1`, a list's footer `ListFooterComponentStyle={{ flexGrow: 1 }}`), a
36 pt glyph in `secondary` with no tile behind it, a `headline` (20 pt
semibold) title with no period, one `subhead` line in `secondary`, and at most
one action, `{ title, onPress, icon?, label? }`, drawn as a small tinted pill.

- One per screen. When every section is empty, show only this: no section
  headers, no intro sentence (Activity idle: "Nothing needs you" / "Approvals
  and running agents show up here.").
- The title says what is missing ("No notes yet", "No tasks in kybern"); the
  line says how it fills or what to do. Use the action only for the one next
  step (New note, Add project, Clear filters).
- Search with no results, everywhere: `magnifyingglass`, “No results for
  “quarterly””, “Check the spelling or try another word.”, Clear search.
- `variant="inline"` is one empty group inside a screen that has content: a
  single `footnote muted` line, with an optional plain action at its end
  (“No notes in kybern yet.” + New note).

### Failures (`Problem.tsx`, `state/problems.ts`)

Never show a raw error. `problemFor(e, "send your message")` (or `errorText` for a plain sentence) words any failure through the shared
`describeProblem`: a headline that states the outcome or the fix with no period, one sentence, at most two buttons and the technical text
behind **Show details** with a copy button. Draw it in the form that fits: `ProblemState` for a page or pane that couldn't load (never a
banner), `ErrorBanner` above or below content, `ProblemRow` inside an `InsetGroup`, `failedToast()` for a command that failed.
The phone never installs, signs in or updates on a computer: a fix there is a sentence that names the machine (“Install it on SatyaMas,
then check again.”) and the button checks again. Pass the `action` as a verb phrase (“load the changes”) and say when work is safe with
`note`. Test text that decides behaviour with `rawErrorMessage`, never with `errorText`.

### Glass kit (`src/ui/glass/`)

Floating chrome in the Liquid Glass style: no bars, glass circles and pills over
content that scrolls underneath. Screens never style glass themselves.

| Piece | Use |
|---|---|
| `GlassSurface` | The material. iOS 26: native Liquid Glass (`expo-glass-effect`); older iOS: chrome blur + tint; Android: opaque `surface` + soft shadow. Reduce Transparency / Increase Contrast: solid with a 1 pt `line` edge. `clip` for cards with content. |
| `GlassGroup` | Sibling surfaces that merge and split as they move (iOS 26). |
| `GlassCircleButton` | 44 pt icon circle, label required. `glass` (floating), `well` (inside a glass card), `prominent` (Send), `negative` (Stop). |
| `GlassButtonGroup` | Several icon buttons on one capsule, 44 pt targets side by side (Home's Tasks · Notes · Settings; the thread's Files · Terminal · Agents at `height={40}`, Agents with its harness logos as `content` in place of an icon). Never a row of separate circles. |
| `GlassPill` | Title pill, chips; `well` inside a glass card (the model pill). `DonePill` closes sheets: text only inside a native iOS 26 header, its own pill with `own` (PageChrome's Edit / Save / Cancel). |
| `FloatingHeader` | Left / centre / right slots over content, safe-area aware, with its top edge; reports its height. |
| `EdgeScroll` | A capped scroller inside a card (the composer's suggestions, a tall menu, a dialog's message, queued follow-ups): each end dissolves only while there is content past it. A colour fade in the card's tone on opaque cards; `mask` (an alpha mask) on glass, where a colour fade would read as a band. Never a hard cut under a panel's header. |
| `ProgressiveEdge` | Where content meets chrome: fully opaque page colour over `solid` points at the screen edge, then an ease-out ramp to clear, with a progressive blur under the ramp on iOS (`blur={false}` behind a glass card; never on Android). |
| `glassEntering` / `glassExiting` | Layout animations for anything glass that appears or leaves (`entering={glassEntering({ from: "below" })}`): from 0.4 opacity, a few points of rise and a no-overshoot spring; `reduced` keeps the opacity step only. `from`: `below` for bottom chrome (toasts), `above` for top chrome, `center` in place. |

Tokens from `useGlass().tokens`: `well` is the fill of a control inside a glass
card (the composer's "+", the model pill); `track` is the unfilled part of a
small gauge or ring drawn on glass (the context ring), at least 3:1 against it.
Text on glass stays `ink` / `secondary`.

Rules: one glass layer per floating surface, never glass on glass (controls in
the composer card use the `well` fill). Never wrap glass in `FadeIn` / `FadeOut`
or fade it toward 0: Liquid Glass stops drawing below about 0.1 opacity and the
surface arrives as bare text (`tests/design-system.test.mjs` fails on a `Fade`
around a `<Glass…>` element). Use `glassEntering` / `glassExiting`, or scale or
move it. A trigger hidden under its open menu uses `GLASS_HIDDEN` (opacity
0.02), never 0, so the circle redraws when the menu closes. Don't clip a
Liquid Glass view (`overflow: hidden` cuts its rim into a second outline);
`GlassSurface clip` clips an inner view instead. Separate glass pills sit at
least 12 pt apart in a plain row, not a `GlassGroup`, so they never merge at
rest. Liquid Glass answers touches itself (`interactive`); the fallbacks
scale to 0.96.

### Page chrome (`src/ui/glass/PageChrome.tsx`)

Every page and sheet header, built from the kit, with `GlassMenuButton` (the
header's menu circle). Import it from `ui/glass/PageChrome` directly, not the
kit index (it uses the menu kit, which uses the index). No native header on
pages: their bar items would draw their own glass.

| Page | Variant | Title |
|---|---|---|
| Top level, from Home or the sidebar: Threads, Notes, Tasks, Projects, Settings, Machines, Pull requests, Activity | `variant="large"` | September `largeTitle` (40 light) at the top of the content; a small centred title fades in once it has passed under the chrome. Pulled past the top it grows up to 8 % from its leading edge. |
| Inside a thread or item: workspace tabs, file, note, task, project, pull request, settings pages, machine | `inline` (default) | Small centred title from the start; `titleAfter={n}` keeps it hidden until the page's own title (a note's, a project's) scrolls n points. |
| Sheets | `SheetChrome` + `SheetTitle` | The platform sheet keeps its grabber and drag. A glass Done pill closes it ("Cancel" on forms that commit with their own button); the title is a `title` heading first in the content on both platforms. Sheet content stays a root ScrollView. |

```tsx
<PageChrome title="Notes" variant="large" actions={[{ icon: "square.and.pencil", label: "New note", onPress }]}>
  <ChromePage>…</ChromePage>              // a Page that scrolls under the chrome
</PageChrome>

<PageChrome title="Tasks" variant="large" actions={[{ menu: items, label: "Task list options" }]}>
  <ChromeList data={rows} renderItem={…} pull={{ refreshing, onRefresh, label }} />
</PageChrome>
```

- `actions`: icon circles `{ icon, label, onPress }`, text pills `{ text, onPress, prominent }`
  (Edit, Save, Done) and menu circles `{ menu, label }` that the themed menu grows
  out of. Falsy entries are skipped. 8 pt apart.
- `left` replaces the back circle (`null` for none); the default is `BackCircle`
  (chevron on iOS, arrow on Android) whenever the stack can go back.
- Scrollers: `ChromePage` (the September 24 pt page), `ChromeList` (FlatList; the
  large title heads the list, the refresh spinner sits below the chrome, `pull`
  adds Android's pull-to-refresh), `ChromeInset` for content that doesn't scroll
  vertically (the task board, the terminal), or `useChromeScroll()` for a custom
  `Animated` scroller (`scrollProps`, `contentTop`, `refreshOffset`).
- Floating bottom bars on these pages (a selection bar, "Send 3 comments") are a
  bottom `ChromeBar`; undo notices use the kit `Toast`.

### ChromeBar (`ChromeBar.tsx`)

For custom floating chrome (the thread screen). Wrap the screen in
`ChromeProvider`; render `<ChromeBar edge="top" scrollY={…}>` and
`<ChromeBar edge="bottom">`; read `useChromeInsets()` for the list's content
insets. The bar pads the safe area, measures itself and publishes its height.
The material is the glass kit's `ProgressiveEdge`: progressive blur and a fade
into `background` on iOS, the fade alone on Android and with Reduce
Transparency. The top material fades in over the first 8 pt of scroll.

**Edge rule** (iOS 26's scroll edge effect): the material hugs the screen edge
and the bar, never a fixed or percentage height.

- Bottom bars: the material is clear at the bar's top edge and solid `EDGE_FADE`
  (24 pt) into the bar, on an eased ramp. Content stays sharp right up to the
  bar and dissolves under its first row (chips, capsules), never above it.
- Top bars: solid over the status bar and header, dissolving over `TOP_FADE`
  (12 pt) just below the header. `FloatingHeader` pages (every `PageChrome`
  page, the thread, Home): solid over the status bar, an ease-out ramp through
  the pills, clear `HEADER_EDGE_SPILL` (32 pt) below them.
- The thread's dock: the edge sits **behind the composer card**, solid from the
  screen edge to the card's bottom and clear by the card's vertical middle
  (progressive blur under the ramp on iOS, the fade alone on Android), riding
  the keyboard. It never reaches the Files · Terminal · Agents capsule: the
  capsule and every strip above the card (back to main, a child's status,
  queued follow-ups, a move notice) float on their own surface (a `lg` glass
  card for the strips), with no band behind them. The card ends 8 pt above the
  home indicator (`useComposerBottomGap`) and 8 pt above the keyboard.
- No hairline, no tinted slab. Anything stacked on a bar (chips, capsules) sits
  on that material without a box of its own. Solid footers over scrolling
  content are ChromeBars too (the pull request “Send to agent” bar). Interactive chrome always sits on the bar; when a bar grows, shift the list
by the delta in one frame instead of animating it. `useWindowControlsInset()`
keeps custom headers clear of the iPadOS window controls (78 pt when windowed);
ChromeBar top bars apply it automatically. Native stack headers handle it
themselves.

### Held messages (`src/features/HeldMessages.tsx`)

A message another thread wants to deliver here waits for the user. One reads as
an incoming bubble at the transcript's end (`HeldBubbles`, list footer): a meta
line “● Sender · Question · waiting for you” (accent dot, the sender opens its
thread), a `card` bubble at radius `lg` with an `xs` tail corner on the leading
bottom, clamped to 6 lines with “Show more”, then Deliver (`tinted`, `small`)
and Dismiss (`plain`, `small`). Several stack like a notification group: a
header “2 messages waiting · Show all · …” (Deliver all, Dismiss all with a
confirmation), the newest bubble in front (4 lines; its actions apply to it)
and one or two card edges behind it, each 6 pt lower and 4 % narrower. Show all
fans them out oldest first (staggered, `SIZE` spring); Show less folds them.
Delivering lifts a bubble away on `MASS`; dismissing sinks and fades while the
rest close the gap. Reduce Motion: fades.

The Agents button on the capsule is the thread's one entry to what it started
(`agentsPillModel.ts`): the plain agents glyph until something is delegated,
then the agents' harness logos overlapped like the desktop's badge (20 pt
plates, 40 % overlap, ringed in the capsule's colour, first harness in front, at
most three plus “+N”), a static 8 pt accent dot bottom-trailing while anything
works, and the held-message count (`WaitingBadge`: accent fill, `onAccent`
tabular number, 19 pt with a background ring, top-trailing). It opens the Agents
sheet. Its spoken label says how many agents, which harnesses, and what works or
waits. The transcript has no list of child threads of its own.
The Agents list opens with a “Waiting for you” group of the same messages
(`HeldSection`).

The Agents list (`AgentsList`, `agentsListModel.ts`; the sheet, `/tasks` and the
iPad inspector) lists **running processes only**: a finished process, failed
ones included, leaves every list and count (the desktop's composer tray lists
`isActiveTask` tasks only; a failed command stays in its turn's work tree). A
process that ends while the list is open fades out in 150 ms and the rows close
the gap (220 ms, no bounce). The Agents (person.2) | Processes (terminal)
`Segmented` shows only while a process runs. Agents: "Needs you" (hand) and
"Running" (working glyph) groups open at the top; finished agents fold under a
"✓ Finished 18 ›" header, closed by default, its chevron turning 0→90° in
180 ms, the choice kept while the app runs. Rows use the inbox anatomy: the
harness logo (a terminal for a process), the title with its age trailing, and a
12 pt status glyph with the status line under it. Segment, headers and logos all
start on the page's 24 pt edge; the row highlight bleeds 12 pt past it.

Agents in sandboxes come first and stand by sandbox only: one soft card each (the
Home card's surface and radius) with the service's tile, the name and the price an
hour, its agents inside with one status line, and "Review" on the ones that wait. They
are in none of the groups below, which keep the agents on a computer. The sheet's
header is then Close · Agents · Stop all.

### Getting a computer (`src/features/connect/Stage.tsx`)

The one page with a picture: the waves over the whole screen, a `largeTitle` in the sky, what it is about in a small
opaque window (`CodeWindow`, `IconWindow`) in the middle, and the buttons on the dark ground in the kit's dark colours
(`NightTheme`). The page in the browser draws a phone with the same window on the same waves, so the code is compared at
a glance. It is for the time before a computer lets this phone in, and nothing else: no header, no composer, one
sentence under the headline at most. The picture is as tall as the content, so large text stays on the sky.

### Composer panel (`GrowingSurface.tsx`, `src/features/SandboxPanel.tsx`)

What a thread needs before it can go on is a panel the composer card grows into, not
a card in the conversation: the same surface, 12 pt from the sides, `xl` corners, 20 pt
inside. The service's tile (44 pt), a `headline` title that asks or names the way out,
one `subhead` line, what it is about in a well, two capsules side by side (stacked
when their words don't fit). The one that goes on is trailing.

- One at a time. The tool pills, the queue and the question pill give way at once; the
  conversation scrolls clear of the panel as it does of the composer.
- The composer stays mounted under it: the draft, caret and attachments survive.
- The grabber, a pull or a flick puts it away; a line above the composer (tile, title,
  chevron) brings it back as it was left. It stays away for as long as the app runs. The
  keyboard has the page for itself: writing shows the line.
- At most 72 % of the page; a long list scrolls between the title and the answers. With
  little room (landscape, a small phone at 160 % text) it reaches the header, never over
  it, and all of it scrolls.
- Motion: one critically damped spring on the height (380 ms), content riding on the top
  edge; retargets mid-way and carries a finger's speed. Glass is one childless layer that
  never fades. What arrives while the page opens is there without growing. Reduce Motion:
  the new size at once, contents fade.

### Pull request card, sheet and page (`PrLinkCard.tsx`, `PrFacts.tsx`, `app/pr-sheet.tsx`, `app/pull.tsx`, `prSheetModel.ts`)

A pull request a turn linked reads as a compact card: title and number, one line
of facts (the compact `StateChip`, checks bar, review, +/−) and `⑂ head › base`
(the head gives way in the middle, the base stays whole). Glass on iOS, the
opaque `surface` on Android; it presses to 0.97. A tap opens the sheet, its own
44 pt ↗ opens GitHub, a long-press offers Copy link and Open on GitHub. Card and
sheet share one read (`prLinkStore.ts`: the project that owns the repository on
any machine, reused for a minute, read again when the sheet opens).

The sheet opens at half height and grows to full. Header: a Close pill, `PR #123`
centred, and one capsule holding … (Open in Kybern, Copy link, Copy branch name)
and ↗ (GitHub). Body, shared with the full page (`PrFacts.tsx`): the tinted
`StateChip` (open green, draft grey, merged accent, closed and conflicts red; a ⌄
when it offers Ready for review or Close) and `repo #123`; the title at 28/34
bold; avatar · author · age; label chips with their GitHub colour dot; one soft
`card` block (radius 20, no lines) of facts: Branch (tap copies), Changes
(unfolds the files), Merge (the shared assessment's headline in its severity),
Reviews (reviewer avatars), Comments, Checks (unfolds every check, failing
first). Folds turn their chevron 180° in 180 ms; nothing staggers in. Then the
Description fold over the Markdown.

The action floats over a bottom `ProgressiveEdge`: a 56 pt `prominent` capsule
with the kit's glass shadow, "⑂ Merge" and, when the repository allows more than
one method, a ⌄ that picks squash / merge commit / rebase (`mergeMethods`). It
shows only when `sheetPrimary` allows Merge, or a draft's Ready for review.
Merge asks first with the desktop dialog's words, shows progress in the capsule,
then a success haptic, the sheet's own toast and the chip's one flourish: the
merged state grows in from 0.86 on `SELECT` as it cross-fades (a fade under
Reduce Motion). The page keeps its back circle, Review and … actions, and its
Conversation section.

### Work tree (`src/features/WorkTree.tsx`, `workTreeModel.ts`)

A turn's folded work reads like the desktop's: a `hammer` row "Worked for 2m 4s"
opens a tree of runs ("› Ran 6 commands · read 1 file", words from the shared
`runSummary`) separated by narration; a run opens to its steps: "Ran" + the
command in a MONO chip on `raised` (`$ cd /home/…`, one line), "Read" + a file
chip, "Thought". Every step opens in place (output, diff, reasoning). A live
turn's folded runs use the same run row, and a call outside any run (in flight,
failed, a lone step) is the same verb + chip line with its state (dotted circle,
check, `!`) in the glyph slot. Lines are 1 pt `line`, levels 22 pt
apart, each stem hanging from the 14 pt glyph slot above it; a last child ends
its stem in a 6 pt rounded elbow. Lines are 40 pt with 44 pt targets, `footnote`
text. Only the chevron moves (0° → 90°, `DURATION.state`, EASE_OUT; none under
Reduce Motion); rows come and go without layout animation and closed details
unmount.

### Status (`src/state/status.ts`, `StatusGlyph`)

`runtimeStatus`, `delegationStatus`, `threadStatus`, `childStatus`, `taskStatus`
return `{ phase, word, tone, active }`. Words are sentence case (“Running”,
“Needs approval”, “Finished”). Draw the phase with
`<StatusGlyph phase={…} animated={info.active} />` (task statuses keep
`status={…}`): queued dashed ring, idle ring, working half pie, waiting
three-quarter pie, done check, failed “!”, stopped cross.

### Schedules (`app/schedules.tsx`, `schedule.tsx`, `ScheduleParts.tsx`, `ScheduleProposal.tsx`, `Wheel.tsx`)

Settings → Schedules is a flat list grouped by computer: a `SectionHeader` with the
count and, for an away machine, a muted `tag` ("Offline") plus a footer saying changes
wait. Each row is the name (`quiet` when paused) over two subtitle lines (how often ·
project, then the next run or "Paused"), `warning` for the failed-last-run line, and a
trailing `Toggle`; its actions are a long-press menu. The editor is a `ChromePage` with
a solid header and a pinned bottom bar (`PageChrome bottom`, shown only while the draft
has changes): Name and prompt `Field`s, When (`Segmented` Days / Hours / Once, 32 pt day
circles or a `Stepper`, the next runs as a footer), Runs with, a collapsible More
options and Past runs. Agent and time are `FitSheet` routes that share the draft through
`state/scheduleEdit.ts`. `Wheel` is a snapping picker column (44 pt rows, five visible,
an adjustable accessibility value) used in pairs or triples for date and time, with no
native date picker. An agent's proposal is a `RequestCardShell` card: clock tile, name
over timing, the prompt in a `raised` quote, `Chip`s for computer, model and More, then
Decline · Edit · Approve. Menus and the delete confirmation use the shared opaque menu
and `confirm`.

`Chip` (`src/ui/Chip.tsx`) is a 28 pt capsule fact (`raised`, or `outlined` for a
toggle); `Stepper` (`src/ui/Stepper.tsx`) is two 32 pt raised circles with a selection
haptic and an adjustable accessibility value.

### Filters (`Segmented.tsx`)

`<Segmented compact options value onChange label />` for list scopes (All /
Working / Pinned / Archived): a capsule track with a raised thumb that slides on
`SELECT` (no recoil, no entrance) with `haptics.select()`, a drawn shadow on both
platforms. Non-compact for short settings choices. An option can be `disabled`. Never a black pill or loose
text tabs.

### Model sheet (`src/features/ModelSheet.tsx`)

One sheet for the composer's Agent & model, Thread setup (embedded in the page,
520 pt) and a Coordinator role's model. A form sheet with a grabber and no
header; VoiceOver closes it with the escape gesture or a Done it finds first.

```
┌ rail 56 ┐┌ panel ───────────────────────────┐
│   📌    ││ Codex               (20 pt, 700)  │
│  ────   ││ ( ⌕ Search models             )   │  SlimSearch, 34 pt
▌ [◎]     ││ ░ GPT-6.2 Sol                📍 ░ │  current: `raised`, radius sm
│ [✳]ᴹ    ││   GPT-6.1 Sol                📌  │  pin: `accent` when pinned
└─────────┘└───────────────────────────────────┘
 ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░  the list dissolves
 (⚡)             High                     ↺      fast · effort · reset, 28 pt
 (●══●══◯──●──●)                                  EffortSlider, 26 pt thumb
```

- Rail: Pinned, a short divider, then one 40 pt tile per real account on the
  machine the chat runs on (`modelSheetAccounts.ts`: that machine's
  `providers.accounts.list`, signed-out logins left out unless current, one
  tile per `<kind>:<email>`). An agent with several accounts badges each tile
  with the account's initial (its name, else its email; never an id) on a 16 pt
  disc in its swatch, cut out of the tile's bottom-end corner by a 2 pt ring in
  the rail's colour and centred on the corner arc. The selected tile has a 2 pt
  ink ring drawn inside its own edge (same radius as the tile), and a 3 × 20 bar
  on the rail's edge, 5 pt clear of the tile, that slides on `SELECT`. The
  title's caption names the account ("BeMe Claude", an email). Tiles keep 44 pt targets through hitSlop. A tile only switches the list; choosing a
  model commits the agent, account and model together. Unset-up agents are
  dimmed and say why when tapped; a locked target (a turn running, a subagent)
  is dimmed and its list says why.
- List: "Agent default" first (`includeDefault`), the name and a description only
  when it adds something, "Use “id”" for an exact ID. No check marks or tiles.
- Pinned models (stored as favourites, per device: `favoriteModels.ts`, keyed
  `<kind>:<account>:<model>`): a pin, never a star (stars are banned). Pinning:
  light haptic, the pin pops 0.85 → 1 on `SELECT` (Android `RECOIL`); a 36 pt
  toggle with a 44 pt target.
- Size: a light picker. It opens at `MODEL_SHEET_DETENT` (58 %) and grows to
  full height when dragged or when the search takes focus (Android's sheet through
  `useSheetExpand`; iOS's form sheet moves up with the keyboard). Title 20/25 bold,
  the account in a 12 pt caption, a 34 pt search, 40–44 pt rows (15 pt name, 12 pt
  line), 40 pt tiles on a 56 pt rail. The list dissolves under the search and above the bar
  (`ProgressiveEdge`, no hairline).
- Bar: hidden when the committed model has no effort, fast or other traits, and
  while the keyboard is up. Fast · effort · reset share one 28 pt line (targets
  grow to 44). Other traits are 28 pt value capsules with menus.
- `EffortSlider`: 22 pt track (`line`), accent fill to the thumb, a dot per effort,
  a 26 pt `surface` thumb in a 30 pt row (44 pt target). Drag (selection haptic per detent, live label), tap a
  dot, or adjust with VoiceOver. Release projects the velocity to a detent
  (`projectedStep`) and springs there on `RECOIL` with that velocity; a tap uses
  `SELECT`. The thumb grows 8 % while held; on Android it also stretches with speed.

Permissions and usage are their own short sheets (`composer-permissions`,
`composer-usage`) from the composer's shield and context ring, sized to their
content (`FitSheet`). `OptionRow`,
`OptionTile` (30 pt), `SlimSearch` (the kit's `SheetSearch`) and `SelectionCheck`
(`ModelPicker.tsx`) remain for option lists; `OptionRow` is 48 pt. The rules are pure in `modelPickerModel.ts`, `effortSliderModel.ts`
and `favoriteModelsModel.ts`.

### Home (`app/index.tsx`, `HomeDashboard.tsx`, `homeModel.ts`)

An overview, then what to pick up: the mark, the bold large-title greeting,
the bento, then up to six threads. Nothing animates in: Home opens many
times a day. The bento's tiles are the cards on the page; the header and the
composer are glass.

```
(≡)          ( ▦ Personal ⌄ )        (☑ 📄 ⚙)     floating header; the space pill only with 2+ spaces
◗                                                   the Kybern mark, 30 pt
Good evening                                        largeTitle (34 bold), the time of day
Sunday, 6 December · 2 threads need you             footnote, secondary: the date and one count
┌──────────────────┐ ┌──────────────┐
│ 🔔         ◎◎    │ │ ◐        ◎   │              22 pt status icon top-left, harness logos top-right
│                  │ │ Running 1    │              small: the name, then its count (regular, tabular)
│ 3                │ └──────────────┘
│ Needs you        │ ┌──────────────┐              hero: 34 pt semibold numeral over its name
│ Fix the login    │ │ ✓            │
│ redirect         │ │ To review 2  │
└──────────────────┘ └──────────────┘
┌────────────────────────────────────┐
│ ∿ Activity       2 agents · 1 process│              the live line, or "Idle"
└────────────────────────────────────┘              GlassSurface tiles (opaque on Android), radius lg, 16 pt inside, 12 pt gaps
Pick up a thread                          View all  bold SectionHeader, 24 pt above, 4 below
[mark] Fix the login redirect          ● Working    the inbox's first six rows (`HOME_THREADS`)
       📁 kybern  💻 fedora                          …
( composer card with the context capsules )        floats over the page; content scrolls under it
```

- Caption: the date through `Intl.DateTimeFormat` and one count: threads that
  need you, else tasks to do, else the date alone.
- Bento (`homeBento`): the space's live top-level threads by `homeBucket` (from
  the inbox's row status). The hero, **Needs you** (a request, a question or a
  failed turn), is the tall tile: its count, up to three harness logos
  (distinct, newest first, `HarnessStack`) and the newest waiting thread's
  title in two lines, or "All clear". **Running** (an agent at work; count and
  logos) and **To review** (a finished turn not yet opened) stack beside it.
  **Activity** runs the full width: "2 agents · 1 process · 1 monitor" at work
  in those threads, "1 thread working" when a turn runs with nothing else live,
  or "Idle". Icons: a bell in the attention colour (`taskColors.urgent`), the
  working glyph (`StatusGlyph`) in `accent`, a check in `positive`, a pulse in
  `secondary`; at zero the icon goes `muted` and the count stays in place, so
  nothing shifts.
- One selector: Home and the Activity page both read `useSpaceLive()` (every
  linked machine's merged lists, the active space's top-level threads) and
  `activityRows`; the tile is summed from the rows the page lists, so it is
  Idle exactly when the page is empty. A page row names what runs ("pnpm dev"),
  its project and, for another machine, the machine. Tiles press to 0.97. Each opens Threads narrowed to it
  (`/library?show=needs`, a "Needs you only ⓧ" chip clears it); on the wide
  layout, whose sidebar is the inbox, its most urgent thread. Activity opens
  Activity. Spoken: "3 threads need you, Claude Code and Codex. Newest: Fix
  the login redirect".
- No Projects section (removed in round 16 to make room for threads): six
  thread rows fill a phone between the bento and the composer, and Projects
  stays in the Threads "…" menu (Go to). The composer's project capsule picks
  the project for a new thread.
- Rhythm: 4–6 pt inside a group (greeting and caption, header and rows), 18 pt
  under the mark, 24 pt between groups (caption → bento → Pick up a thread).
- No task list: Tasks is one tap away in the header, and the caption names the
  count of tasks to do when no thread needs you.
- The dock floats over the page as on the thread screen: the `ProgressiveEdge`
  sits behind the composer card (solid at the screen edge, clear by the card's
  middle, blur on iOS only), and the page's bottom inset is the dock's height
  plus 16 so the last content scrolls clear.
- Never paired: the September welcome and Connect your computer. Offline or
  reconnecting: the caption says so (with Check connection), and the rest
  shows the phone's copies.

### Composer context line (`src/features/ComposerContext.tsx`)

Home's composer says where a new thread runs as a row of small capsules at the
top of the card, above the input: "(📁 camera-app ⌄) (💻 MacBook ⌄) (⑂ Local ⌄)". Three parts, each its own picker (`composerContextModel.ts`): the
project (ink 600, folder icon, the project picker sheet), the machine (laptop
icon, `MachineChip layout="inline"`; only with two or more machines, since one
machine needs no choice) and, for a git project, the workspace (branch icon; a
menu: This checkout / New worktree, and a worktree's Base branch submenu).
`ContextCapsule`: 28 pt, radius full, 10 pt sides, the `well` fill of the model
pill, a 14 pt icon, a `caption` label (500, the project 600), a 9 pt ⌄; 6 pt
apart; 44 pt targets through `CAPSULE_SLOP`. All three fit a 360 pt phone at
once: `CAPSULE_MAX` caps the project at 120 pt and the machine and workspace at
96, and those two show short faces (`capsuleMachineName`: the device word,
"Treshnandas-MacBook-Pro" → "MacBook", else the first word; "Local" /
"Worktree"). Full names stay in the menus and spoken labels. The row never
wraps: if it still overflows (large text) it scrolls sideways and its ends
dissolve through a mask (works on glass). Nothing but pickers sits on it;
agent activity lives on Home's Activity tile. The model pill below names the model
(`pillModelName`: "Opus 5.5", the agent's default model, or "Default"), never
the agent.

### Scope bar (`src/features/ScopeBar.tsx`)

Notes and Tasks open with one compact row under the search: the space chip
(`SpaceSwitcher always`, so Manage spaces stays reachable with one space; it
reads "All spaces" by default) and a
project filter capsule (“All projects ⌄”, “Global ⌄”, “kybern ⌄” with the
project's dot) opening a menu of All projects, then Global and the space's
projects. Both are `ValueCapsule`s and open the same menus as the inbox's
space picker and project filter. `useProjectScope(screen, linkedProjectId)`
remembers the filter per screen per computer in SecureStore; a `projectId` link
preselects without overwriting it; switching to a space without the chosen
project resets it to All projects. Switching filters swaps the list, no motion.
The bar pads itself for edge-to-edge use; inside a page that already pads its
content (Notes, Tasks) pass `inset={false}` instead of cancelling the padding
with negative margins.

### Thread inbox (`app/library.tsx`, `Sidebar.tsx`, `ThreadRows.tsx`, `inboxModel.ts`)

The Threads screen, the iPad sidebar and Home's "Pick up a thread" are one
design, after T3 Code's thread list. Every linked machine's threads, merged:
no machine filter in lists (the composer picks the machine for a new thread).

- Header: back, the **space picker** as the centre title (`SpaceTitle`: a glass
  pill with the space's tile, name and ⌄; the menu lists **All spaces** (the
  default, a grid mark), then the spaces with their tiles and project counts,
  the active one checked, then New space and Manage spaces). With one space the
  title is plain text and New space sits in "…". Then search and "…" (Start a
  thread; Projects, Pull requests, Activity, Resume a session; Agent, Archived
  threads, Mark all as read). Below: the filter line, "All projects ⌄" (the
project filter, a `label` ink value with a chevron, so it reads as a control
and not a heading) and, when Home's bento or the Agent menu narrowed the list,
a filled chip on the trailing edge ("To review ×", `raised`, 32 pt, 44 pt
target) whose tap clears it. No
  link list at the bottom: Home's capsule has Tasks, Notes and Settings.
- Shelves (`inboxItems`), in this order, each a bold `SectionHeader` (15 pt
  ink glyph, the name in `sectionHeader`, the count in `count` muted). None of
  them fold:
  1. 📌 **Pinned**, only when something is pinned.
  2. ⚡ **Running**: agents at work, newest first. (T3 folds its Working
     shelf; the owner asked for running first and open.)
  3. ✋ **Needs you**: approval, input, failed, finished-not-yet-seen, in that
     order, then newest.
  4. 🕘 **Recent**: everything else, newest first, 20 rows, then "Show 25
     more", then the computers' unlisted threads. With no other shelf it has
     no heading. Every row is the same row (the slim tail went with the
     previews, round 18). Dimming means only that the thread's machine is
     offline (`threadRowInk.ts`): the row at 55% and "Offline" in its meta
     line.
  No segmented control: a segment would hide threads that need the reader.
  Search and the archive are one flat list. Home's "Pick up a thread" shows the
  first six in this order (`inboxOrder`).
- Pagers: "Show 25 more" only ever follows a group that has rows and more to
  show. A list with no rows has no pager, even while the computers hold
  unlisted threads.
- Empty and filtered (`inboxEmpty`): one centred `Empty` naming the filter and
  the way out, the most specific filter first. Search: "No results for “x”" +
  Clear search. Home's tiles: "Nothing to review" / "Finished threads you
  haven't opened yet show up here.", "Nothing needs you", "No agents are
  working" (with " in kybern" under a project filter) + **Show all threads**,
  which clears every filter. Archive: "No archived threads". Nothing listed but
  older threads on the computers: "No recent threads" + Show older threads. A
  project or agent alone: "No threads in site" + Show all threads. Nothing at
  all: "No threads yet", no action.
- Row, after Synara's list:

  ```
  [mark] Title, one line ……………………………………………  ⑂  ● Approval
         Two lines of the latest reply, secondary, cut
         with an ellipsis…
         📁 project   💻 machine                      ⑂ #2212
  ```

  The agent's mark, the title in one line (`rowTitle`, 17 pt medium; the iPad
  sidebar's narrow column `label`). Then two lines of the latest reply
  (`subhead` secondary; `footnote` in the sidebar), then 📁 project and 💻
  machine (two or more machines) in `footnote`, with the pull request mark on
  the right in `positive` ("#2212" for one, "2" for several). Title-line
  marks: a muted branch glyph for a worktree or a fork, then the status:
  Approval, Needs input and Failed keep their dot and `caption` label (accent
  for requests, red for failed); a working agent is a breathing accent dot and
  an unseen finish an accent dot; without a status, the time (a pin when
  pinned). The iPad sidebar's narrow column keeps the dot on the right and
  puts the label under the title. A row without a reply keeps its title and
  meta line (60 pt, 11 pt above and below); one with a reply pads 14. 12 pt
  inside the list's 12 pt edge, no cards, no hairlines. Long-press lifts the
  row as a card and opens the thread menu; the phone keeps Pin and Archive
  swipes. The spoken label adds the pull requests and the reply's first
  100 characters.
- A thread in a sandbox shows the service's tile (`ServiceTile`, 14 pt) and the
  sandbox's name in the machine's place (the service's until it has one), and
  "Asleep" after it in muted text. Other states get a word only when a person
  can act: one that couldn't start is under Needs you with "Reconnect" or "Not
  started" in amber at the time's place. No branch glyph and no dimming. The
  computer is named only while that is offline.
- Row data (`src/state/rowPreview.ts`, `rowFacts.ts`): the reply is the
  daemon's `Thread.latest_reply_preview`, else the last finished answer of a
  transcript the phone holds (memory, the disk cache, or the small
  `kybern-row-facts.json` kept beside it), else none. Pull requests come from
  the transcripts' `pull_request_linked` cards. Both are derived when a
  transcript changes (in the runtime's batched notify) and stripped once
  (`stripMarkdownPreview`); a row only reads its own thread's ready entry.
  Previews never fetch a transcript.
- iPad sidebar header: the space picker, New thread · Hide sidebar, and "…"
  (the thread options plus Tasks, Notes, Projects, Pull requests, Activity,
  Resume a session and Settings).
- Switching space or project swaps the list without motion.

### Copy helpers

`plural(n, { one, other })` and `count(n, "helper")` in `src/state/format.ts`:
“1 helper”, “2 need you”. Build strings whole. Sentence case, verb-first
buttons, errors say what to do next.

### Haptics (`haptics.ts`)

| Moment | Call |
|---|---|
| A value commits (status, priority, criteria, segmented) | `haptics.select()` |
| Swipe threshold crossed, sheet detent catches, a model starred | `haptics.threshold()` |
| The effort slider crosses a detent | `haptics.select()` |
| Delete / archive commits | `haptics.commit()` |
| Task started, follow-up sent | `haptics.success()` |
| Android long-press menu opens | `haptics.menu()` (no-op on iOS) |
| Chip/scope switch, scroll, entrances | none |

Haptics are never the only feedback.

## Motion (`src/components/liquid/motion.ts`)

One vocabulary from liquid-gooey: **liquid** (mass leads via `MASS`, size
follows via `SIZE`, corners on `CORNER`), **weight** (sheets `SHEET`, panes
`PANE`; nothing appears from scale 0), **momentum** (`withMomentum(config,
velocity)` on release), **recoil** (`RECOIL`, dampingRatio 0.8, only when a
finger or mass carried energy), **inertia** (`project(position, velocity)`
decides where a flick lands), **gooey** (`gooeyLag` / `TRAIL`: an outline lags
its content; content never scales). **select** (`SELECT`, critically damped):
a selection moving after a tap (segmented thumbs, the model checkmark).

Android draws every glass element with the same shape, size and layout as iOS,
as a flat opaque `surface` with a drawn shadow, and moves with this same
vocabulary: menus morph out of their trigger with the trailing outline, sheets
carry momentum, inertia and recoil, pressed pills and circles scale to 0.96,
glass entrances settle without overshoot. Header actions are the same on both
(Android refreshes lists by pulling, never with an extra header button).

- Pages push like iOS on both platforms. iOS keeps the native push. Android
  pages opt in with `page(...)` in `app/_layout.tsx` (`src/navigation/
  AndroidStack.tsx`, react-native-screen-transitions' native-stack adapter):
  the new page slides in from the right over the old one, which drifts 30 %
  left under a 12 % veil, on a critically damped spring (380 ms); back
  reverses it. A swipe from the left 64 pt follows the finger, and the release
  (position plus velocity) decides whether it goes back; the spring carries the
  finger's speed. Hardware and system back play the same pop once released
  (the library is patched to hold a back with expo-router's `usePreventRemove`:
  expo-router 58's navigation never emits the `beforeRemove` it listened for). A
  `router.replace` never plays a close; a thread taking its real id (`swap`)
  appears in place. Sheets keep their own presentation and never move the page
  under them; in-page tabs never slide. Reduce Motion / Remove animations: a fade.
- "Working on it" (`WorkingSlot`, `keepsWorkingSlot`): the slot at the end of a
  thread joins in the render that adds the outgoing bubble and stays while
  the thread is open; the indicator fades in and out inside it, so a turn
  starting or ending never changes the list's height under a landing bubble.
- Sending (`SendTransition.tsx`): the text and images lift out of the composer
  card and land on the real bubble, which stays hidden until the overlay sits
  exactly on it: one bubble at a time. The overlay follows its landing spot's
  steady motion (keyboard, scroll) exactly and glides over a step (a row
  inserted above, a clamp) on a critically damped spring, never jumping. From
  Home the thread opens under the flight, which lands on the thread's own
  bubble once its list shows. After a send the list scrolls itself (round 15's
  hold, then `maintainScrollAtEnd`); on Android nothing jumps to an estimated
  end.
- Fingers → springs carrying velocity. No finger → `EASE_OUT` (`CSS_EASE_OUT`
  for Reanimated CSS transitions), `EASE_IN_OUT` for in-place morphs.
  Durations in `DURATION`; nothing without a finger runs past 300 ms.
- Animate transform and opacity. Width/height only on absolute, childless
  layers (the segmented thumb, the growing composer's surface).
- Reduce Motion: every spring carries `ReduceMotion.System`; travel becomes a
  `FADE` cross-fade. Native iOS components keep their system motion.
- No motion on tab/scope switches, scrolling or typing. No `entering` on list
  rows.

## Don't

- Use `Alert.alert` as a menu, or add a Cancel row to a menu.
- Fill a button with `ink`, white or red; use more than one `prominent` per screen.
- Write a `fontSize`, `borderRadius`, hex color or `"Menlo"` in a screen.
- Letter-space an input.
- Hand-roll a row, section header, toast, sheet or segmented control.
- Center a row's content with `justifyContent: "center"`.
- Put `display: "contents"` on a native wrapper around interactive rows (it
  hides them from VoiceOver).
- Use stock Android dialogs, menus or ripples; translucent menus on Android.
- Animate `BlurView` intensity, `elevation`, or a layout property of a view with children.
