// The glass kit: floating chrome for every screen. Read each file's header.
//   GlassSurface / GlassGroup / GlassFill   the material, merging, the bare fill
//   GlassCircleButton / GlassButtonGroup    44 pt icon circles and a capsule of them
//   GlassPill / DonePill                    title pill, chips, a sheet's Done
//   FloatingHeader                          left / centre / right over content
//   ProgressiveEdge                         blur + fade where content meets chrome
//   EdgeScroll                              a capped scroller in a card whose ends dissolve
//   useGlass                                mode (liquid, blur, solid), edge, tokens
//   glassEntering / glassExiting            layout animations that keep glass drawing
//   GLASS_HIDDEN                            how a trigger hides under its open menu
// PageChrome (page and sheet headers, GlassMenuButton) is imported from
// `./PageChrome` directly: it uses the menu kit, which uses this index.
export { GlassSurface, GlassGroup, GlassFill, type GlassLift } from "./GlassSurface";
export { GlassCircleButton, GlassButtonGroup, type GlassCircleVariant, type GlassGroupItem } from "./GlassCircleButton";
export { GlassPill, DonePill } from "./GlassPill";
export { FloatingHeader, HEADER_EDGE_SPILL, HEADER_ROW } from "./FloatingHeader";
export { ProgressiveEdge } from "./ProgressiveEdge";
export { EdgeScroll, EDGE_SCROLL_FADE } from "./EdgeScroll";
export { useGlass, useReduceTransparency, useIncreaseContrast, type Glass } from "./useGlass";
export { resolveGlassMode, glassNeedsEdge, glassTokens, GLASS_ENTER_FROM, GLASS_EXIT_TO, GLASS_HIDDEN, type GlassMode } from "./mode";
export { glassEntering, glassExiting, type GlassAnchor } from "./motion";
