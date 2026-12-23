# Mockups: `Frame`

A `Frame` in a ```ui block is a canvas for a mockup of an app, a window or a screen. (A website or landing page is an HTML file
opened with `kybern_preview_open`, so it can be scrolled and resized like the real one.) Inside it you draw freely with `style`, as in React.
Outside it nothing changes: catalog components, no styles.

```ui
<script>
  const [tab, setTab] = useState("Today")
  const card = { background: "#1c1c1f", borderRadius: 20, padding: 16, gap: 6 }
</script>
<Frame device="phone" caption="Today" style={{ background: "#0c0c0e", color: "#f5f5f7" }}>
  <Box style={{ padding: "62px 20px 40px", gap: 16 }}>
    <Text style={{ fontSize: 32, fontWeight: 700 }}>Good morning</Text>
    <Box style={{ flexDirection: "row", gap: 8 }}>
      {["Today", "Week"].map(t => <Box key={t} onClick={() => setTab(t)} style={{ padding: "8px 14px", borderRadius: 99, fontSize: 15, fontWeight: 600, background: tab === t ? "#f5f5f7" : "#1c1c1f", color: tab === t ? "#0c0c0e" : "#a0a0a8" }}>{t}</Box>)}
    </Box>
    <Box style={card}>
      <Box style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Icon name="coffee" size={22} color="#e0a96d" />
        <Text style={{ flex: 1, fontSize: 17, fontWeight: 600 }}>Next delivery</Text>
        <Text style={{ fontSize: 15, color: "#a0a0a8" }}>Friday</Text>
      </Box>
    </Box>
  </Box>
</Frame>
```

**Frame**: `device` = `phone` (390 × 844), `window` (1100 × 700, with a title bar) or none (a bare canvas, 640 wide, as tall as
what is on it). `width`, `height`, `caption`, `note` (one line under it), `selected`, `style` (background, colour, padding).
Design at real size: 17 px body text on a phone, 44 px targets. Kybern scales the whole canvas to the chat and opens it at full
size on a click; never shrink type to fit. A phone draws its own status bar (keep the top 54 px free) and the bar at the bottom
(34 px); `status="none"` hides them. Fill the screen: content that ends half way down reads as unfinished.
What does not fit is cut off; a list in a `Box` with `flex: 1, overflowY: "auto"` scrolls once the mockup is opened.

**Parts**: `Box` (or `div`, `button`), `Text` (or `p`, `h1`…, `span`, `b`), `Icon`, `Image src`, inline `<svg>`. `Switch checked
onChange`, `Progress value` and `<input placeholder>` are drawn to fit the canvas; colour a Switch with `style={{ accentColor }}`.
`Chart` works too, in Kybern's look. Any part takes `onClick`; `hover` and `press` are style objects (`hover={{ background: "#222" }}`).

**Style** is CSS in camelCase: numbers are px, strings as in CSS.
- A `Box` stacks its children; `flexDirection: "row"` (or `display: "flex"`) sets them side by side. `gap`, `alignItems`,
  `justifyContent`, `flex: 1`, `flexWrap`, `marginLeft: "auto"`; `display: "grid"` with `gridTemplateColumns: "repeat(3, 1fr)"` or `"1fr 300px"`.
- `position: "absolute"` with `top`, `right`, `bottom`, `left`, `inset`, `zIndex`, placed in the box around it: for headers and tab bars over content, badges, sheets.
- `background` (colours, `linear-gradient`, `radial-gradient`, several at once), `border`, `borderRadius`, `boxShadow`, `outline`,
  `opacity`, `backdropFilter: "blur(20px)"` for glass, `overflow: "hidden"`, `aspectRatio`.
- `fontSize`, `fontWeight`, `lineHeight`, `letterSpacing`, `textAlign`, `textTransform`, `color`, `whiteSpace: "nowrap"`, `textOverflow:
  "ellipsis"`, `WebkitLineClamp`. Fonts are the system's, `monospace` and `serif`. Text style passes down to children.
- Not drawn: animation, `transform: rotate` on boxes, `filter` other than blur, masks, `textShadow`, `calc()`, CSS classes, media queries.

**Icons**: the catalog's (check, x, plus, search, home, user, heart, star, lock, calendar, settings, cart, coffee, music, camera,
map-pin and so on), and chevron-left/right/up/down, more, menu, mic, send, share, bookmark, bell, download, upload, copy, eye,
edit, trash, refresh, filter, sliders, image, video, message, wifi, volume, next, previous, shuffle, repeat, list, grid, logout,
help, card, truck, external, sparkles, percent, bag, scan, crown. For any other, write the `<svg>`. No emoji as icons.

**Options**: put two or three phones in a `<Grid columns={3}>`, each with a `caption`, then a `Choice` to pick one. Repeat rows with
`.map` and shared parts with small functions in the script. Pictures you do not have are gradients, never grey boxes with "image".
One accent colour, two or three text colours, one radius for cards. Real words and plausible numbers, never lorem ipsum.
