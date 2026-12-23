// Icons a mockup needs beyond the catalog's (`UI_ICONS`): the furniture of app screens. Drawn on a 24 grid with a round 1.75 stroke
// and shared as path data, so a canvas shows the same glyph on every client.
const ICONS: Record<string, string> = {
  "chevron-left": "M15 5l-7 7 7 7", "chevron-right": "M9 5l7 7-7 7", "chevron-up": "M5 15l7-7 7 7", "chevron-down": "M5 9l7 7 7-7",
  more: "M5 12h.01M12 12h.01M19 12h.01", menu: "M4 7h16M4 12h16M4 17h16", mic: "M12 3a3.5 3.5 0 0 0-3.5 3.5v5a3.5 3.5 0 0 0 7 0v-5A3.5 3.5 0 0 0 12 3zM5 11.5a7 7 0 0 0 14 0M12 18.5V22",
  send: "M21 3L10 14M21 3l-6.5 18-4.5-7-7-4.5z", share: "M12 15V3M7.5 7L12 2.5 16.5 7M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7", bookmark: "M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-4.5L6 21z",
  bell: "M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9M10 20.5a2.2 2.2 0 0 0 4 0", download: "M12 3v12M7.5 11L12 15.5 16.5 11M4 20h16", upload: "M12 16V4M7.5 8L12 3.5 16.5 8M4 20h16",
  copy: "M10 8.5h9a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 8.5 19v-9A1.5 1.5 0 0 1 10 8.5zM5 15.5A1.5 1.5 0 0 1 3.5 14V5A1.5 1.5 0 0 1 5 3.5h9A1.5 1.5 0 0 1 15.5 5",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z", edit: "M4 20l1-4.5L16.5 4a2 2 0 0 1 3 0l.5.5a2 2 0 0 1 0 3L8.5 19zM14.5 6l3.5 3.5", trash: "M4 6.5h16M9 6.5V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5v2M6 6.5l1 13A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5l1-13M10 11v5.5M14 11v5.5",
  refresh: "M20 11.5A8 8 0 0 0 6 6.5L3.5 9M3.5 4v5h5M4 12.5a8 8 0 0 0 14 5l2.5-2.5M20.5 20v-5h-5", filter: "M4 6h16M7 12h10M10 18h4", sliders: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4",
  image: "M5 4h14a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 19 20H5a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 5 4zM4 17l5-5 4 4 2.5-2.5L20 18M15.5 9h.01", video: "M4.5 6H14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 14 18H4.5A1.5 1.5 0 0 1 3 16.5v-9A1.5 1.5 0 0 1 4.5 6zM15.5 10.5L21 7v10l-5.5-3.5",
  message: "M20.5 11.5a8 8 0 0 1-11.8 7L4 20l1.5-4.2a8 8 0 1 1 15-4.3z", wifi: "M2.5 9a14 14 0 0 1 19 0M5.7 12.5a9.2 9.2 0 0 1 12.6 0M9 16a4.4 4.4 0 0 1 6 0M12 19.5h.01", volume: "M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11",
  play: "M7.5 4.5l12 7.5-12 7.5z", pause: "M8.5 5v14M15.5 5v14",
  next: "M6 5l9 7-9 7zM18 5v14", previous: "M18 5l-9 7 9 7zM6 5v14", shuffle: "M3 7h3.5c5 0 6 10 11 10H21M3 17h3.5c1.7 0 2.9-1.2 3.9-2.7M13.6 9.7C14.6 8.2 15.8 7 17.5 7H21M18.5 4.5L21 7l-2.5 2.5M18.5 14.5L21 17l-2.5 2.5", repeat: "M4 11V9.5A2.5 2.5 0 0 1 6.5 7H20M17 4l3 3-3 3M20 13v1.5a2.5 2.5 0 0 1-2.5 2.5H4M7 14l-3 3 3 3",
  list: "M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01", grid: "M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z", logout: "M14 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20H14M10.5 12H21M17.5 8.5L21 12l-3.5 3.5",
  help: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.1.900-1.1 1.8M12 16.5h.01", card: "M4 5.5h16A1.5 1.5 0 0 1 21.5 7v10a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 17V7A1.5 1.5 0 0 1 4 5.5zM2.5 10h19M6 15h4", truck: "M2.5 6h11.5v10.5H2.5zM14 9.5h4l3.5 3.5v3.5H14M7 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM17.5 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  external: "M10 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5V14M14 4h6v6M20 4l-9 9", sparkles: "M11 4l1.8 5.2L18 11l-5.2 1.8L11 18l-1.8-5.2L4 11l5.2-1.8zM19 15.5v5M16.5 18h5", percent: "M6 18L18 6M7.5 9.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM16.5 18.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z", bag: "M5.5 8h13l1 13h-15zM8.5 10.5V7a3.5 3.5 0 0 1 7 0v3.5",
  scan: "M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5M7 12h10", crown: "M4 18.5L3 7l5.5 4L12 5l3.5 6L21 7l-1 11.5z",
};
/** Other sets' names for them. */
const SAME: Record<string, string> = {
  "more-horizontal": "more", ellipsis: "more", dots: "more", hamburger: "menu", microphone: "mic", notification: "bell", notifications: "bell", pencil: "edit", delete: "trash", bin: "trash", "refresh-cw": "refresh", reload: "refresh", photo: "image", picture: "image",
  chat: "message", "message-circle": "message", bubble: "message", speaker: "volume", sound: "volume", "skip-forward": "next", "skip-back": "previous", forward: "next", "log-out": "logout", "sign-out": "logout", question: "help", "help-circle": "help",
  "credit-card": "card", delivery: "truck", shipping: "truck", "external-link": "external", sparkle: "sparkles", magic: "sparkles", discount: "percent", "shopping-bag": "bag", caret: "chevron-down", back: "chevron-left", adjustments: "sliders", "sliders-horizontal": "sliders", qr: "scan",
};
/** The shape of an icon the catalog does not have, or null. */
export function frameIcon(name: string): string | null {
  const key = name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  const own = Object.prototype.hasOwnProperty.call(SAME, key) ? SAME[key]! : key;
  return Object.prototype.hasOwnProperty.call(ICONS, own) ? ICONS[own]! : null;
}
export const FRAME_ICONS = Object.keys(ICONS);
