// The type scale, without the monospace roles (`theme.tsx` adds those, since
// MONO depends on the platform). Pure, so the tests read the same table.
//
// Weight carries the hierarchy (round 16, the owner: "we are not using Bold
// enough"): titles are bold with negative tracking per size, section headers
// are bold ink at 17 pt, row titles medium, reading text regular. The
// `letterSpacing` values are iOS's (SF); Android's Inter replaces any negative
// value with its own size-specific tracking (`fontFamily.ts`).

export const scale = {
  /** Home's greeting and large page titles: SF Large Title, bold. */
  largeTitle: { fontSize: 34, lineHeight: 41, letterSpacing: -0.7, fontWeight: "700" },
  /** One per screen: page titles (Settings, a note, a task, Connect). */
  title: { fontSize: 28, lineHeight: 34, letterSpacing: -0.5, fontWeight: "700" },
  /** In-page headers, empty-state and dialog titles. */
  headline: { fontSize: 20, lineHeight: 25, letterSpacing: -0.3, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 26, fontWeight: "400" },
  /** Long-form reading (assistant answers, note bodies). */
  prose: { fontSize: 17, lineHeight: 26, fontWeight: "400" },
  /** The primary line of a list row (inbox and Home threads). */
  rowTitle: { fontSize: 17, lineHeight: 22, fontWeight: "500" },
  callout: { fontSize: 16, lineHeight: 24, fontWeight: "400" },
  subhead: { fontSize: 15, lineHeight: 21, fontWeight: "400" },
  /** Control labels: buttons, chips, menu rows. */
  label: { fontSize: 15, lineHeight: 21, fontWeight: "500" },
  footnote: { fontSize: 13, lineHeight: 19, fontWeight: "400" },
  /** A heading over a group of rows, in ink: inbox shelves, Settings groups, Notes and Tasks groups, sheet sections. */
  sectionHeader: { fontSize: 17, lineHeight: 22, letterSpacing: -0.2, fontWeight: "700" },
  /** The number beside a section header, in `muted`: "Recent 329". */
  count: { fontSize: 15, lineHeight: 22, fontWeight: "400", fontVariant: ["tabular-nums"] as ["tabular-nums"] },
  caption: { fontSize: 13, lineHeight: 19, fontWeight: "400" },
} as const;
