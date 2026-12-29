// How a sandbox service's tile looks at a size, with the desktop's numbers (`apps/gpuix/src/sandboxes/ServiceTile.tsx`).
interface Mark {
  top: string;
  bottom: string;
  border: string;
  scale: number;
}

const MARKS: Readonly<Record<string, Mark>> = {
  boat: { top: "#ffffff", bottom: "#eef0f6", border: "rgba(0, 0, 0, 0.09)", scale: 0.6 },
  instabox: { top: "#1f1f21", bottom: "#000000", border: "rgba(255, 255, 255, 0.16)", scale: 0.82 },
};

export function serviceTileLook(service: string, size: number): { radius: number; glyph: number; mark: Mark | null } {
  const mark = Object.hasOwn(MARKS, service) ? MARKS[service]! : null;
  // Beside a line of text the mark takes more of the tile, or it is only a speck.
  const scale = mark ? (size < 20 ? Math.max(mark.scale, 0.76) : mark.scale) : 0;
  return { radius: Math.round(size * 0.26), glyph: Math.round(size * scale), mark };
}
